import { isDeepStrictEqual } from "node:util";
import { compileRules, decodeNodeConfig } from "@edgeweir/config-compiler";
import { type LogEntry, type RuleInput, ruleDto, type SimulationInput } from "@edgeweir/contract";
import { schema } from "@edgeweir/db";
import type { EdgeRule, NodeConfig, Site } from "@edgeweir/proto";
import {
  authRuleIndex,
  bindLists,
  classifyRawPath,
  corsAllowOrigin,
  geoDecision,
  grantInScope,
  hostFormMatches,
  hotlinkDecision,
  ipMatches,
  listReferences,
  parseExpression,
  pathExtension,
  pathInScope,
  type ReplayOptions,
  type ReplayRule,
  type ReplaySample,
  simulatePipeline,
  toBytes,
  userAgentDecision,
} from "@edgeweir/rule-engine";
import { asc, eq } from "drizzle-orm";
import type { AppContext } from "../lib/context";
import { fail } from "../lib/errors";
import { queryLogs } from "./access-logs";
import { listBindings } from "./config-input";
import { replaySample } from "./replay-sample";
import { getRevision, latestRevision } from "./revisions";
import { findSite } from "./sites";

function prerequisites(
  cfg: NodeConfig,
  site: Site,
  sample: ReplaySample,
  rawPath?: string,
): ReplayOptions {
  const v = sample.values;
  const access = site.accessControl;
  const ip = v["ip.src"],
    path = v["http.request.uri.path"];
  const raw = rawPath ?? v["http.request.uri"];
  const views =
    typeof raw === "string"
      ? classifyRawPath(toBytes(raw.split("?")[0] ?? ""), site.encodedPathExemptions)
      : undefined;
  const before: NonNullable<ReplayOptions["before"]> = [];
  const dynamic = (phase: string) => before.push({ phase, action: "dynamic" });
  const block = (phase: string, status = 403) => before.push({ phase, action: "block", status });
  const matches = (entries: string[]) =>
    typeof ip === "string" && entries.some((cidr) => ipMatches(ip, cidr));
  const lists = Object.fromEntries(cfg.ipLists.map((list) => [list.id, list.entries]));
  const platform = cfg.ipLists.filter((list) => list.platform);
  const allowed = platform.some((list) => list.kind === "allow" && matches(list.entries));
  const siteAllowed = access?.allowListIds.some((id) => matches(lists[id] ?? [])) ?? false;
  const extensions = !cfg.extensionsDisabled && site.extensions.length > 0;
  if (!site.enabled) block("admission", 404);
  else dynamic("admission");
  if (!allowed) dynamic("bans");
  if (site.maintenance) {
    const { allowedCidrs, allowedPathPrefixes } = site.maintenance;
    const byPath =
      typeof path === "string" &&
      views &&
      !views.noExemption &&
      allowedPathPrefixes.some(
        (prefix) =>
          path.startsWith(prefix) &&
          (!views.views || views.views.every((view) => view.startsWith(prefix))),
      );
    if (!byPath && !matches(allowedCidrs)) {
      if (
        (allowedCidrs.length && ip === undefined) ||
        (allowedPathPrefixes.length && (!views || !path))
      )
        dynamic("maintenance");
      else block("maintenance", 503);
    }
  }
  if (typeof path === "string" && path.startsWith("/.edgeweir/"))
    before.push({ phase: "reserved", action: "unknown", reason: "node_endpoint" });
  if (extensions) dynamic("extension");
  if (ip === undefined && (platform.some((l) => l.kind === "block") || access?.blockListIds.length))
    dynamic("lists");
  else if (
    !allowed &&
    (platform.some((l) => l.kind === "block" && matches(l.entries)) ||
      (!siteAllowed && access?.blockListIds.some((id) => matches(lists[id] ?? []))))
  )
    block("lists");
  else before.push({ phase: "lists", action: "pass" });
  const geo = access?.geo;
  if (geo && !siteAllowed) {
    const country = v["ip.geoip.country"],
      subdivision = v["ip.geoip.subdivision"],
      asn = v["ip.geoip.asnum"];
    if (
      typeof path !== "string" ||
      !views ||
      (geo.countries.length && country === undefined) ||
      (geo.subdivisions.length && (country === undefined || subdivision === undefined)) ||
      (geo.asns.length && asn === undefined)
    )
      dynamic("geo");
    else if (
      pathInScope(path, geo.pathPrefixes, geo.exceptPathPrefixes, views) &&
      geoDecision(geo, {
        country: String(country),
        subdivision: String(subdivision),
        asnum: Number(asn),
      }) === "deny"
    )
      block("geo");
  }
  const cors = access?.cors;
  if (
    cors &&
    !cors.preflightToOrigin &&
    (!v["http.request.method"] || v["http.request.method"] === "OPTIONS")
  ) {
    const origin = v["http.request.headers.origin"],
      method = v["http.request.headers.access-control-request-method"];
    if (
      !v["http.request.method"] ||
      !views ||
      typeof path !== "string" ||
      typeof origin !== "string" ||
      typeof method !== "string"
    )
      dynamic("cors");
    else if (origin && method && grantInScope(path, cors.pathPrefixes, views)) {
      if (corsAllowOrigin(cors, origin))
        before.push({ phase: "cors", action: "respond", status: 204 });
      else block("cors");
    }
  }
  const hot = access?.hotlink;
  if (hot && !siteAllowed) {
    const ref = v["http.referer"],
      origin = v["http.request.headers.origin"];
    if (
      typeof path !== "string" ||
      typeof ref !== "string" ||
      !views ||
      views.ambiguous ||
      views.views ||
      (hot.checkOrigin && typeof origin !== "string")
    )
      dynamic("hotlink");
    else if (
      hotlinkDecision(hot, {
        path,
        extension: pathExtension(path),
        referer: ref,
        origin: String(origin ?? ""),
        siteHost: (host) =>
          site.domains.some((d) => hostFormMatches((d.wildcard ? "*." : "") + d.name, host)),
      }) === "deny"
    )
      before.push({
        phase: "hotlink",
        action: hot.redirectUrl ? "redirect" : "block",
        status: hot.redirectUrl ? 302 : 403,
      });
  }
  const ua = access?.userAgents;
  if (ua && !siteAllowed) {
    const agent = v["http.user_agent"];
    if (typeof path !== "string" || typeof agent !== "string" || !views) dynamic("user_agent");
    else if (
      pathInScope(path, ua.pathPrefixes, ua.excludePathPrefixes, views) &&
      userAgentDecision(ua.rules, agent) === "deny"
    )
      block("user_agent");
  }
  if (site.authRules.length) {
    const index =
      typeof path === "string" && views ? authRuleIndex(site.authRules, path, views) : undefined;
    if (index === "ambiguous") block("auth", 400);
    else if (index !== null) dynamic("auth");
  }
  if (site.apiSecurityJson) dynamic("api_security");
  const host = v["http.host"];
  const domain =
    typeof host === "string"
      ? (site.domains.find((d) => !d.wildcard && !d.match && d.name === host) ??
        site.domains.find((d) => d.wildcard && hostFormMatches("*." + d.name, host)))
      : undefined;
  const excluded =
    domain &&
    site.tls?.redirectExcludedDomains.includes((domain.wildcard ? "*." : "") + domain.name);
  return {
    before,
    lists,
    exempt: allowed || siteAllowed,
    bulk: site.bulkRedirects,
    forceHttps: site.tls?.forceHttps && !excluded,
    httpsStatus: !domain
      ? undefined
      : domain.tlsPending
        ? 0
        : site.certificateId
          ? site.tls?.redirectStatus || 301
          : 503,
    extensions,
    cc: !!site.protection?.cc,
    underAttack: site.protection?.underAttack || cfg.platformProtection?.underAttack,
    aiCrawl: !!site.aiCrawl,
    crs: site.waf?.mode,
    bodyLimit: Number(site.requestBodyLimit ?? 104857600),
  };
}

function compiled(rule: EdgeRule, scope: ReplayRule["scope"]): ReplayRule {
  if (!rule.expression || !rule.action) fail("RULE_INVALID", "incomplete rule");
  return {
    id: rule.id,
    phase: rule.phase,
    expression: rule.expression,
    action: rule.action,
    scope,
  };
}

export async function simulateRules(app: AppContext, input: SimulationInput, demo: boolean) {
  if (demo) fail("DEMO_READ_ONLY", "simulation unavailable");
  const current = await findSite(app.db, input.id);
  const limitations = ["offline", "no_geoip_lookup", "no_live_crs"];
  let log: LogEntry | undefined;
  if (input.source.kind === "log") {
    const { time, ref } = input.source;
    const entries = await queryLogs(
      app,
      {
        siteId: input.id,
        from: time,
        to: new Date(Date.parse(time) + 1).toISOString(),
        ip: "",
        path: "",
        limit: 1,
      },
      ref,
    );
    log = entries.entries[0];
    if (!log || log.siteId !== input.id || log.id !== ref)
      fail("SITE_NOT_FOUND", "sample unavailable");
    limitations.push(
      "normalized_path_only",
      "collection_settings_not_historical",
      "observed_response_only",
    );
  }
  const requested = input.baseRevision
    ? await getRevision(app.db, current.clusterId, input.baseRevision)
    : undefined;
  const row = requested ?? (await latestRevision(app.db, current.clusterId));
  if (!row) fail("SITE_NOT_FOUND", "site configuration unavailable");
  const cfg = decodeNodeConfig(row.ir);
  const site = cfg.sites.find((s) => s.id === input.id);
  if (!site) fail("SITE_NOT_FOUND", "site configuration unavailable");
  limitations.push(requested ? "revision_rules_and_lists" : "current_rules_and_lists");
  if (input.baseRevision && !requested) limitations.push("revision_unavailable");
  const sample = replaySample(input, site, log, current);
  const rawPath =
    input.sampleOverrides?.rawPath ??
    (input.source.kind === "synthetic" ? input.source.sample.rawPath : undefined);
  const options: ReplayOptions = {
    ...prerequisites(cfg, site, sample, rawPath),
    single: input.mode === "single",
    assumptions: input.assumptions,
  };
  const edit = input.candidate;
  const target = input.ruleId ?? (edit && ("ruleId" in edit ? edit.ruleId : edit.id));
  const bindings = listBindings(cfg.ipLists);
  const draft = (rule: RuleInput, id: string): ReplayRule => {
    const expression = parseExpression(rule.expression, rule.phase);
    if (listReferences(expression).some((name) => !bindings[name]))
      fail("RULE_INVALID", "unavailable list");
    const [result] = compileRules([
      { id, phase: rule.phase, expression: bindLists(expression, bindings), action: rule.action },
    ]);
    if (!result) fail("RULE_INVALID", "invalid rule");
    return { ...compiled(result, "site"), enabled: rule.enabled };
  };
  const rules = site.rules.map((r) => compiled(r, "site"));
  // Disabled rules are not in the wire configuration.
  if (target && !rules.some((r) => r.id === target) && !requested) {
    const stored = await app.db
      .select()
      .from(schema.edgeRule)
      .where(eq(schema.edgeRule.siteId, input.id))
      .orderBy(asc(schema.edgeRule.priority));
    const disabled = stored.find((r) => r.id === target && !r.enabled);
    if (disabled)
      rules.splice(
        stored.filter((r) => r.enabled && r.priority < disabled.priority).length,
        0,
        draft(ruleDto.parse(disabled), target),
      );
  }
  if (target && !rules.some((r) => r.id === target)) fail("SITE_NOT_FOUND", "rule unavailable");
  const baselineRules = options.single
    ? rules.filter((r) => r.id === target)
    : [...cfg.platformRules.map((r) => compiled(r, "platform")), ...rules];
  const baseline = simulatePipeline(sample, baselineRules, {
    ...options,
    maxSteps: input.candidate ? 128 : 256,
  });
  let candidate = null;
  let actionChanged = false;
  if (edit) {
    const original = baselineRules.find((r) => r.id === target);
    const replacement =
      "ruleId" in edit
        ? { ...(original as ReplayRule), enabled: edit.enabled }
        : draft(edit, target ?? "draft");
    actionChanged = !!original && !isDeepStrictEqual(original.action, replacement.action);
    const next = target
      ? baselineRules.map((r) => (r.id === target ? replacement : r))
      : [...baselineRules, replacement];
    candidate = simulatePipeline(sample, next, {
      ...options,
      maxSteps: 256 - baseline.steps.length,
    });
  }
  const missing = new Set<string>();
  for (const result of [baseline, candidate])
    for (const step of result?.steps ?? []) {
      if (step.scope === "platform") {
        delete step.fields;
        delete step.changes;
        continue;
      }
      for (const [key, state] of Object.entries(step.fields ?? {}))
        if (state !== "present" && state !== "empty") missing.add(key);
    }
  const differences = new Set<string>();
  if (candidate) {
    const key = (s: (typeof baseline.steps)[number]) => s.ruleId ?? s.phase;
    const previous = new Map(
      baseline.steps.map((s) => [s.branch + ":" + key(s), JSON.stringify(s)]),
    );
    for (const step of candidate.steps) {
      const id = step.branch + ":" + key(step);
      if (
        previous.get(id) !== JSON.stringify(step) ||
        (actionChanged &&
          step.ruleId === target &&
          step.match !== false &&
          step.match !== undefined)
      )
        differences.add(key(step));
      previous.delete(id);
    }
    for (const id of previous.keys()) differences.add(id.slice(id.indexOf(":") + 1));
    if (candidate.action !== baseline.action || candidate.status !== baseline.status)
      differences.add("outcome");
  }
  return {
    revision: row.revision,
    bulkRedirectPath: "original" as const,
    observed: log
      ? {
          time: log.time,
          requestId: log.requestId,
          status: log.status,
          blockReason: log.blockReason,
          blockRuleId: log.blockRuleId,
          ruleIds: log.ruleIds,
          wafRuleIds: log.wafRuleIds,
          wafBlocked: log.wafBlocked,
          tlsVersion: log.tlsVersion,
        }
      : null,
    baseline,
    candidate,
    differences: [...differences],
    firstDifference: [...differences][0] ?? null,
    missingFields: [...missing],
    limitations,
    overrides: Object.keys(input.sampleOverrides ?? {}),
  };
}
