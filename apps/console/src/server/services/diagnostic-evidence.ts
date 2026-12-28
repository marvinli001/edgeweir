import { X509Certificate } from "node:crypto";
import { decodeNodeConfig, nodeRequirements } from "@edgeweir/config-compiler";
import {
  activeHealthCheck,
  type DiagnosticCheck,
  type DiagnosticInput,
  type DiagnosticPlan,
  nodeSupportsFeature,
  tlsSettings,
} from "@edgeweir/contract";
import { schema } from "@edgeweir/db";
import { and, arrayContains, asc, desc, eq, gte, inArray, notInArray } from "drizzle-orm";
import type { AppContext } from "../lib/context";
import { isOnline } from "../lib/node-online";
import { queryLogs } from "./access-logs";
import { additionalCertificateIds } from "./certificates";
import { evidence } from "./diagnostic-network";
import {
  downAddresses,
  effectiveAddresses,
  nodeIpRows,
  schedulingAddressesOf,
} from "./node-addresses";
import { siteOriginHealth } from "./origin-health";
import { originQuality } from "./origin-quality";
import { type Executor, rolloutTargets, targetFor } from "./revisions";

type Site = typeof schema.site.$inferSelect;
type Emit = (check: DiagnosticCheck) => void;

export async function snapshot(db: Executor, site: Site, input: DiagnosticInput, emit: Emit) {
  const targets = await rolloutTargets(db, site.clusterId);
  const needs = new Map<number, string[]>();
  for (const revision of [targets.stable, targets.candidate]) {
    if (revision) needs.set(revision.revision, nodeRequirements(decodeNodeConfig(revision.ir)));
  }
  const nodes = await db
    .select({
      id: schema.node.id,
      features: schema.node.supportedFeatures,
      region: schema.nodeGroup.regionId,
      lastSeen: schema.node.lastSeenAt,
      status: schema.nodeConfigStatus,
    })
    .from(schema.node)
    .leftJoin(schema.nodeGroup, eq(schema.node.nodeGroupId, schema.nodeGroup.id))
    .leftJoin(schema.nodeConfigStatus, eq(schema.node.id, schema.nodeConfigStatus.nodeId))
    .where(and(eq(schema.node.clusterId, site.clusterId), eq(schema.node.status, "active")))
    .orderBy(asc(schema.node.id));
  const ids = nodes.map((n) => n.id);
  const ips = await nodeIpRows(db, ids);
  const down = await downAddresses(db, ids);
  const [pool] = await db
    .select({ check: schema.originPool.activeHealthCheck })
    .from(schema.originPool)
    .where(eq(schema.originPool.siteId, site.id));
  const health = activeHealthCheck.parse(pool?.check ?? {});
  const plan: DiagnosticPlan = {
    total: 0,
    targets: [],
    port: site.certificateId ? (site.httpsPorts[0] ?? null) : null,
    path:
      health.enabled && health.type === "http" && /^\/(?!\/)[a-zA-Z0-9/_-]*$/.test(health.path)
        ? health.path
        : null,
  };
  const addresses: string[] = [];
  const regions = new Set<string>();
  for (const n of nodes) {
    const target = targetFor(n, targets);
    const r = n.status;
    const online = isOnline(n.lastSeen);
    const current =
      !!target &&
      r?.appliedRevision === target.revision &&
      r.appliedContentHash === target.contentHash;
    const configured = schedulingAddressesOf(ips.get(n.id) ?? []);
    const usable = effectiveAddresses(configured, down.get(n.id) ?? new Set()).addresses;
    const region = n.region ?? "";
    const role = targets.candidate
      ? targets.canaryNodeIds.has(n.id)
        ? "CANARY"
        : "STABLE"
      : "CURRENT";
    const missing = target
      ? needs.get(target.revision)?.filter((feature) => !nodeSupportsFeature(n.features, feature))
      : [];
    if (missing?.length)
      emit({
        ...evidence("node", "failed", "MISSING_FEATURE", n.id, missing.join(", ")),
        revision: target?.revision ?? null,
      });
    if (r?.certificateFailures.some((f) => f.certificateId === site.certificateId))
      emit(evidence("tls", "failed", "CERT_LOAD", n.id, "", "", r.reportedAt.toISOString()));
    const reason = !online
      ? "OFFLINE"
      : r?.state === "failed"
        ? "APPLY_FAILED"
        : !target || !r
          ? "NO_RECEIPT"
          : !current
            ? "OLD_REVISION"
            : !r.dataPlaneHealthy
              ? "UNHEALTHY"
              : !usable.length
                ? "DRAINED"
                : role;
    const state =
      reason === "NO_RECEIPT"
        ? "unknown"
        : reason === role
          ? "passed"
          : reason === "DRAINED" || reason === "OFFLINE"
            ? "warning"
            : "failed";
    emit({
      ...evidence(
        "node",
        state,
        reason,
        n.id,
        [
          role,
          r?.state,
          r?.appliedRevision,
          r?.revisionReceiptVerified ? "verified" : "unverified",
          n.lastSeen?.toISOString(),
          region,
        ].join(" · "),
        String(target?.revision ?? ""),
        r?.reportedAt.toISOString(),
      ),
      revision: r?.appliedRevision ?? null,
    });
    if (!online || !r?.dataPlaneHealthy) continue;
    addresses.push(...usable);
    if (!usable.length) continue;
    plan.total++;
    if (plan.targets.length >= 3 || regions.has(region) || !plan.port) continue;
    const address = usable.find(
      (a) =>
        input.families.includes(a.includes(":") ? "ipv6" : "ipv4") &&
        configured.some((c) => c.address === a && c.source === "configured"),
    );
    if (!address || plan.targets.some((t) => t.address === address)) continue;
    regions.add(region);
    plan.targets.push({
      node: n.id,
      region,
      address,
      http: current && r.state === "applied" && !missing?.length && !!plan.path,
    });
  }
  if (!nodes.length) emit(evidence("node", "unknown", "NO_NODES", "cluster"));
  const [published] = await db
    .select({ records: schema.dnsRevision.records })
    .from(schema.dnsBinding)
    .innerJoin(
      schema.dnsRevision,
      eq(schema.dnsBinding.appliedRevision, schema.dnsRevision.revision),
    )
    .where(
      and(eq(schema.dnsBinding.clusterId, site.clusterId), eq(schema.dnsBinding.mode, "auto")),
    );
  const live = published?.records
    .filter((r) => r.type === "A" || r.type === "AAAA")
    .map((r) => r.data);
  return { plan, addresses: live ? addresses.filter((a) => live.includes(a)) : addresses };
}

export async function certificateEvidence(db: Executor, site: Site, host: string, emit: Emit) {
  if (!site.certificateId) {
    emit(evidence("tls", "skipped", "NO_HTTPS", "binding"));
    return [];
  }
  const ids = [site.certificateId, ...(await additionalCertificateIds(db, site.id))];
  const mtls = tlsSettings.parse({ ...site.tlsSettings, certificateId: site.certificateId })
    .clientCertificate.mode;
  const rows = await db
    .select({ chain: schema.certificate.chainPem })
    .from(schema.certificate)
    .where(inArray(schema.certificate.id, ids));
  const leaves = rows.flatMap((r) => (r.chain ? [new X509Certificate(r.chain)] : []));
  const matching = leaves.filter((c) => c.checkHost(host));
  const valid = matching.filter(
    (c) => Date.parse(c.validTo) > Date.now() && Date.parse(c.validFrom) <= Date.now(),
  );
  emit(
    evidence(
      "tls",
      valid.length ? "passed" : leaves.length ? "failed" : "unknown",
      !leaves.length
        ? "NO_CERT"
        : !matching.length
          ? "SAN_MISMATCH"
          : !valid.length
            ? "CERT_TIME"
            : "BOUND",
      "binding",
      matching.map((c) => [host, c.validTo, c.fingerprint256].join(" · ")).join(", "),
      host,
    ),
  );
  if (mtls !== "off") emit(evidence("tls", "warning", "MTLS", "binding", mtls));
  return valid.map((c) => c.fingerprint256);
}

export async function originEvidence(app: AppContext, id: string, since: number, emit: Emit) {
  const health = await siteOriginHealth(app.db, id);
  let reports = 0;
  for (const origin of health) {
    for (const r of origin.nodes) {
      if (Date.parse(r.reportedAt) < since) continue;
      reports++;
      emit(
        evidence(
          "origin",
          r.healthy ? "passed" : "failed",
          r.healthy ? "HEALTHY" : "DOWN",
          r.source,
          [origin.originId, r.nodeId, r.lastErrorCode].join(" · "),
          "",
          r.reportedAt,
        ),
      );
    }
  }
  if (!reports) emit(evidence("origin", "unknown", "NO_HEALTH", "heartbeat"));
  const quality = await originQuality(app.db, { id, range: "1h" });
  if (Date.parse(quality.from) < since) return;
  for (const item of quality.items)
    if (item.requests)
      emit(
        evidence(
          "origin",
          item.errors ? "warning" : "passed",
          "QUALITY",
          "1h",
          JSON.stringify({
            id: item.originId,
            backup: item.backup,
            requests: item.requests,
            failures: item.failures,
            p95Ms: item.p95Ms,
          }),
        ),
      );
}

export async function sampleEvidence(
  app: AppContext,
  input: DiagnosticInput,
  site: Site,
  since: number,
  until: number,
  emit: Emit,
) {
  const rules = await app.db
    .select({
      priority: schema.cacheRule.priority,
      action: schema.cacheRule.action,
      ttl: schema.cacheRule.edgeTtlSeconds,
    })
    .from(schema.cacheRule)
    .where(eq(schema.cacheRule.siteId, site.id))
    .orderBy(asc(schema.cacheRule.priority));
  const [purge] = await app.db
    .select({ at: schema.cacheTask.finishedAt })
    .from(schema.cacheTask)
    .where(
      and(
        arrayContains(schema.cacheTask.siteIds, [site.id]),
        notInArray(schema.cacheTask.type, ["prefetch", "sitemap"]),
        gte(schema.cacheTask.finishedAt, new Date(since)),
      ),
    )
    .orderBy(desc(schema.cacheTask.finishedAt))
    .limit(1);
  emit(
    evidence(
      "cache",
      "passed",
      "CURRENT_POLICY",
      "config",
      JSON.stringify({ generation: site.cacheGeneration, rules, finished: purge?.at }),
    ),
  );
  const { entries, truncated } = await queryLogs(
    app,
    {
      siteId: site.id,
      host: input.host,
      requestId: input.requestId,
      from: new Date(Math.max(since, until - input.range * 60000)).toISOString(),
      to: new Date(until).toISOString(),
      path: "",
      ip: "",
      limit: input.requestId ? 30 : 1,
    },
    input.requestRef,
  );
  if (truncated && input.requestId) emit(evidence("protection", "warning", "TRUNCATED", "logs"));
  if (!entries.length)
    for (const name of ["cache", "protection"] as const)
      emit(evidence(name, "unknown", site.logSampleRate ? "NO_SAMPLE" : "NOT_SAMPLED", "logs"));
  for (const row of entries) {
    const source = `${row.method} ${row.status}`;
    emit({
      ...evidence(
        "cache",
        row.cacheStatus ? "passed" : "unknown",
        "CACHE_STATUS",
        source,
        [row.cacheStatus, row.tier].join(" "),
        "",
        row.time,
      ),
      requestRef: row.id,
    });
    const blocked = !!row.blockReason || row.wafBlocked;
    const origin = row.status === 403 && row.upstreamStatus === 403 && !blocked;
    const observed = row.ruleIds.length || row.wafRuleIds.length || row.apiSecurity?.issues.length;
    const reason = blocked
      ? "EDGE_BLOCK"
      : origin
        ? "ORIGIN_403"
        : row.status === 403
          ? "UNKNOWN_403"
          : observed
            ? "LOG_ONLY"
            : "NO_BLOCK";
    emit({
      ...evidence(
        "protection",
        blocked || origin ? "failed" : reason === "UNKNOWN_403" ? "unknown" : "passed",
        reason,
        source,
        [
          row.blockReason,
          row.wafRuleIds.length ? `CRS ${row.wafRuleIds.join(",")}` : "",
          row.blockRuleId,
          ...row.ruleIds,
          row.apiSecurity?.issues.map((i) => i.mode).join(","),
          row.upstreamStatus || "",
          row.upstreamStatus ? `${row.upstreamMs}ms` : "",
        ]
          .filter(Boolean)
          .join(" · "),
        "",
        row.time,
      ),
      requestRef: row.id,
    });
  }
}
