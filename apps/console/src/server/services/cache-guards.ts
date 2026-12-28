import { createHash, createHmac, randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { get } from "node:https";
import { cacheGuardConflict, decodeNodeConfig } from "@edgeweir/config-compiler";
import {
  EXTENSIONS_CACHE_ONLY_FEATURE,
  type ExtensionManifest,
  forbiddenOriginRange,
} from "@edgeweir/contract";
import { schema } from "@edgeweir/db";
import { and, asc, eq, inArray } from "drizzle-orm";
import { fail } from "../lib/errors";
import { isOnline } from "../lib/node-online";
import { type Executor, latestRevision, type Tx } from "./revisions";

type Guard = typeof schema.cacheGuard.$inferSelect;
type Site = Pick<typeof schema.site.$inferSelect, "id" | "clusterId" | "enabled">;

export async function guardsFor(db: Executor, ids: string[]) {
  return ids.length
    ? db
        .select()
        .from(schema.cacheGuard)
        .where(inArray(schema.cacheGuard.siteId, ids))
        .orderBy(asc(schema.cacheGuard.extensionId))
    : [];
}

export async function activeNodes(db: Executor, clusterId: string) {
  return db
    .select({ node: schema.node, status: schema.nodeConfigStatus })
    .from(schema.node)
    .leftJoin(schema.nodeConfigStatus, eq(schema.nodeConfigStatus.nodeId, schema.node.id))
    .where(and(eq(schema.node.clusterId, clusterId), eq(schema.node.status, "active")))
    .orderBy(asc(schema.node.id));
}

export function activation(cluster: string, nodes: string[], hosts: string[], sha: string) {
  return createHash("sha256")
    .update(JSON.stringify([cluster, nodes, hosts.sort(), sha]))
    .digest("hex");
}

export function conflictsWithGuard(m: ExtensionManifest) {
  return !!(
    m.sidecar ||
    m.hooks.includes("access") ||
    m.hooks.includes("body_filter") ||
    (m.hooks.includes("access_late") &&
      !(m.capabilities.length === 1 && m.capabilities[0] === "early_hints"))
  );
}

async function inspect(db: Executor, site: Site, id: string, sha: string) {
  const rows = await activeNodes(db, site.clusterId);
  const domains = await db
    .select()
    .from(schema.siteDomain)
    .where(eq(schema.siteDomain.siteId, site.id));
  const bindings = await db
    .select({ manifest: schema.extensionVersion.manifest })
    .from(schema.siteExtension)
    .innerJoin(schema.extension, eq(schema.extension.id, schema.siteExtension.extensionId))
    .innerJoin(
      schema.extensionVersion,
      and(
        eq(schema.extensionVersion.extensionId, schema.extension.id),
        eq(schema.extensionVersion.version, schema.extension.activeVersion),
      ),
    )
    .where(
      and(
        eq(schema.siteExtension.siteId, site.id),
        eq(schema.siteExtension.enabled, true),
        eq(schema.extension.enabled, true),
      ),
    );
  const [policy] = await db
    .select({ httpsPorts: schema.site.httpsPorts })
    .from(schema.site)
    .where(eq(schema.site.id, site.id));
  const head = await latestRevision(db, site.clusterId);
  const current = head && decodeNodeConfig(head.ir).sites.find((s) => s.id === site.id);
  const wire = current?.extensions.find((e) => e.id === "_cache_only");
  const record =
    wire && JSON.parse(wire.configJson).records.find((r: { id: string }) => r.id === id);
  const conflict =
    (current && cacheGuardConflict(current)) ||
    policy?.httpsPorts.length !== 1 ||
    policy.httpsPorts[0] !== 443 ||
    bindings.some(({ manifest }) => conflictsWithGuard(manifest as ExtensionManifest));
  const hosts = domains.map((d) => d.name);
  const nodes = rows.map((r) => r.node.id);
  const applied = rows.filter(
    ({ node, status }) =>
      head &&
      record &&
      current?.extensions.some((entry) => entry.id === id) &&
      status?.state === "applied" &&
      status.dataPlaneHealthy &&
      status.revisionReceiptVerified &&
      status.appliedRevision === head.revision &&
      status.appliedContentHash === head.contentHash &&
      isOnline(node.lastSeenAt) &&
      node.supportedFeatures.includes(EXTENSIONS_CACHE_ONLY_FEATURE) &&
      node.extensionStatus.some((s) => s.id === id && s.sha256 === sha && s.state === "loaded"),
  ).length;
  const fingerprint = activation(site.clusterId, nodes, hosts, sha);
  const eligible =
    !conflict &&
    site.enabled &&
    nodes.length > 0 &&
    nodes.length === applied &&
    hosts.length > 0 &&
    hosts.length <= 16 &&
    domains.every((d) => d.kind === "exact");
  return {
    hosts,
    nodes,
    applied,
    conflict,
    revision: head?.revision ?? 0,
    eligible,
    fingerprint,
    armed: record?.ready === true,
  };
}

export async function protection(db: Executor, site: Site, id: string, sha: string) {
  const guard = (await guardsFor(db, [site.id])).find((g) => g.extensionId === id);
  const s = await inspect(db, site, id, sha);
  const ready = s.eligible && s.armed && guard?.activation === s.fingerprint;
  return {
    ready,
    applied: s.applied,
    total: s.nodes.length,
    revision: s.revision,
    reason: ready
      ? null
      : s.conflict
        ? "ROUTE_CONFLICT"
        : !guard || !s.nodes.length || s.applied !== s.nodes.length
          ? "GUARD_PENDING"
          : "INGRESS_UNVERIFIED",
  };
}

// Pin each DNS result, use the site's TLS identity and never follow a redirect.
async function probe(guard: Guard, host: string, nodes: string[]) {
  const addresses = await lookup(host, { all: true });
  if (
    !addresses.length ||
    addresses.length > 32 ||
    addresses.some((a) => forbiddenOriginRange(a.address, []) !== null)
  )
    return false;
  const seen = new Set<string>();
  for (const { address } of addresses) {
    const nonce = randomBytes(16).toString("hex");
    const proof = await new Promise<string | undefined>((resolve, reject) => {
      const request = get(
        {
          hostname: address,
          servername: host,
          agent: false,
          signal: AbortSignal.timeout(2500),
          path: `/.edgeweir/cache-check/${nonce}`,
          headers: { Host: host, [guard.header]: JSON.stringify(guard.member) },
        },
        (res) => {
          const value = res.headers["x-cache-proof"];
          res.destroy();
          resolve(res.statusCode === 503 && typeof value === "string" ? value : undefined);
        },
      );
      request.on("error", reject);
    });
    const owner = nodes.find(
      (node) =>
        createHmac("sha256", guard.generation)
          .update([guard.siteId, node, host, nonce].join("/"))
          .digest("base64") === proof,
    );
    if (!owner) return false;
    seen.add(owner);
  }
  return seen.size === nodes.length;
}

export async function bindGuard(
  tx: Tx,
  site: Site,
  manifest: ExtensionManifest,
  sha: string,
  enabled: boolean,
  repeat: boolean,
) {
  if (!manifest.cache_only) return;
  const { member } = manifest.cache_only;
  const header = manifest.cache_only.header.toLowerCase();
  const rows = await guardsFor(tx, [site.id]);
  const previous = rows.find((g) => g.extensionId === manifest.id);
  if (!enabled && !previous) return;
  if (
    (previous && (previous.header !== header || previous.member !== member)) ||
    (!previous &&
      (rows.length >= 8 || rows.some((g) => g.header === header && g.member === member)))
  )
    fail("EXTENSION_CONFIG_INVALID", "conflicting local cache constraint", { scope: "site" });
  const guard = previous ?? {
    siteId: site.id,
    extensionId: manifest.id,
    member,
    header,
    generation: randomBytes(16).toString("hex"),
    activation: "",
  };
  let value = "";
  if (enabled && previous && repeat) {
    const s = await inspect(tx, site, manifest.id, sha);
    if (s.eligible) {
      const results = await Promise.all(
        s.hosts.map((host) => probe(guard, host, s.nodes).catch(() => false)),
      );
      if (results.every(Boolean)) value = s.fingerprint;
    }
  }
  await tx
    .insert(schema.cacheGuard)
    .values({ ...guard, activation: value })
    .onConflictDoUpdate({
      target: [schema.cacheGuard.siteId, schema.cacheGuard.extensionId],
      set: { activation: value },
    });
}
