import { isIP } from "node:net";
import { isExtensionCounter, MAX_EXTENSION_COUNTERS } from "@edgeweir/contract";
import { type Database, schema } from "@edgeweir/db";
import { eq, sql } from "drizzle-orm";
import { lockStats, lockUsage } from "../lib/locks";
import type { Executor } from "./revisions";
import { addTrafficCounter } from "./stats-counter";
import {
  cleanDimensions,
  DIMENSION_COLUMNS,
  type DimensionBucket,
  dimensionUpsert,
  mergeDimensions,
  type ReportedDimensions,
  reportedAsNames,
} from "./stats-dims";

/** Buckets accepted per ReportStats call; the rest of a larger batch is dropped. */
export const MAX_STATS_PER_REPORT = 5000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** One per-minute, per-site bucket as a node reports it. */
export interface ReportedMinuteStats {
  minute: Date;
  siteId: string;
  requests: number;
  bytesSent: number;
  bytesReceived: number;
  cacheHits: number;
  cacheMisses: number;
  statusCodes: Record<string, number>;
  topUrls?: Record<string, number>;
  topIps?: Record<string, number>;
  /** OWASP CRS rule id → matched requests. */
  wafRules?: Record<string, number>;
  /** Id of a rule with the log action → matched requests (rule-log-v1). */
  loggedRules?: Record<string, number>;
  extCounters?: Record<string, number>;
  /** Requests access authentication refused (access-auth-v1). */
  authFailures?: number;
  /** Bytes WebP / AVIF variants saved against their originals (image-convert-v1). */
  imageBytesSaved?: number;
  /** Responses served as Markdown converted from HTML (markdown-v1). */
  markdownResponses?: number;
  /** Countries, networks, referrers, clients, protocols, block reasons, challenges (stats-dims-v1). */
  dimensions?: ReportedDimensions;
}

interface Bucket extends DimensionBucket {
  minute: string;
  site_id: string;
  requests: number;
  bytes_sent: number;
  bytes_received: number;
  cache_hits: number;
  cache_misses: number;
  status_codes: Record<string, number>;
  top_urls: Record<string, number>;
  top_ips: Record<string, number>;
  waf_rules: Record<string, number>;
  logged_rules: Record<string, number>;
  ext_counters: Record<string, number>;
  auth_failures: number;
  image_bytes_saved: number;
  markdown_responses: number;
}

/**
 * Adds a node's per-minute counters to node_minute_stats with a single
 * statement per report: buckets that share a minute and site are summed first
 * (an upsert cannot touch the same row twice), the batch travels as one JSON
 * parameter (no per-row parameters, so no protocol limit on the batch size),
 * buckets of sites outside the node's cluster (or unknown) are dropped by the
 * join, and existing rows are incremented. Returns how many of the reported
 * buckets were accepted.
 */
export async function ingestMinuteStats(
  db: Executor,
  node: { id: string; clusterId: string },
  reported: ReportedMinuteStats[],
): Promise<number> {
  const buckets = new Map<string, Bucket>();
  const perSite = new Map<string, number>();
  for (const s of reported.slice(0, MAX_STATS_PER_REPORT)) {
    if (!UUID_RE.test(s.siteId) || Number.isNaN(s.minute.getTime())) continue;
    if (
      ![
        s.requests,
        s.bytesSent,
        s.bytesReceived,
        s.cacheHits,
        s.cacheMisses,
        s.authFailures ?? 0,
        s.imageBytesSaved ?? 0,
        s.markdownResponses ?? 0,
        ...Object.values(s.statusCodes),
      ].every((n) => Number.isSafeInteger(n) && n >= 0)
    )
      continue;
    const siteId = s.siteId.toLowerCase();
    const minute = new Date(s.minute);
    minute.setUTCSeconds(0, 0);
    perSite.set(siteId, (perSite.get(siteId) ?? 0) + 1);
    const key = `${minute.getTime()}|${siteId}`;
    const b = buckets.get(key);
    if (!b) {
      buckets.set(key, {
        minute: minute.toISOString(),
        site_id: siteId,
        requests: s.requests,
        bytes_sent: s.bytesSent,
        bytes_received: s.bytesReceived,
        cache_hits: s.cacheHits,
        cache_misses: s.cacheMisses,
        status_codes: Object.fromEntries(
          Object.entries(s.statusCodes).filter(([code]) => /^[1-5][0-9]{2}$/.test(code)),
        ),
        top_urls: cleanTop(s.topUrls, "url"),
        top_ips: cleanTop(s.topIps, "ip"),
        waf_rules: cleanTop(s.wafRules, "rule"),
        logged_rules: cleanTop(s.loggedRules, "id"),
        ext_counters: mergeExtensionCounters({}, s.extCounters),
        auth_failures: s.authFailures ?? 0,
        image_bytes_saved: s.imageBytesSaved ?? 0,
        markdown_responses: s.markdownResponses ?? 0,
        ...cleanDimensions(s.dimensions, s.requests),
      });
      continue;
    }
    Object.assign(b, mergeDimensions(b, cleanDimensions(s.dimensions, s.requests)));
    b.requests = addTrafficCounter(b.requests, s.requests);
    b.bytes_sent = addTrafficCounter(b.bytes_sent, s.bytesSent);
    b.bytes_received = addTrafficCounter(b.bytes_received, s.bytesReceived);
    b.cache_hits = addTrafficCounter(b.cache_hits, s.cacheHits);
    b.cache_misses = addTrafficCounter(b.cache_misses, s.cacheMisses);
    b.auth_failures = addTrafficCounter(b.auth_failures, s.authFailures ?? 0);
    b.image_bytes_saved = addTrafficCounter(b.image_bytes_saved, s.imageBytesSaved ?? 0);
    b.markdown_responses = addTrafficCounter(b.markdown_responses, s.markdownResponses ?? 0);
    b.top_urls = mergeTop(b.top_urls, cleanTop(s.topUrls, "url"));
    b.top_ips = mergeTop(b.top_ips, cleanTop(s.topIps, "ip"));
    b.waf_rules = mergeTop(b.waf_rules, cleanTop(s.wafRules, "rule"));
    b.logged_rules = mergeTop(b.logged_rules, cleanTop(s.loggedRules, "id"));
    b.ext_counters = mergeExtensionCounters(b.ext_counters, s.extCounters);
    for (const [code, n] of Object.entries(s.statusCodes)) {
      if (/^[1-5][0-9]{2}$/.test(code))
        b.status_codes[code] = addTrafficCounter(b.status_codes[code] ?? 0, n);
    }
  }
  if (buckets.size === 0) return 0;

  const t = schema.nodeMinuteStats;
  const result = await db.execute<{ site_id: string }>(sql`
    with stored as (
    insert into ${t} (minute, node_id, site_id, requests, bytes_sent, bytes_received, cache_hits, cache_misses, status_codes, top_urls, top_ips, waf_rules, logged_rules, ext_counters, auth_failures, image_bytes_saved, markdown_responses, ${dimensionList})
    select b.minute, ${node.id}::uuid, b.site_id, b.requests, b.bytes_sent, b.bytes_received,
           b.cache_hits, b.cache_misses, coalesce(b.status_codes, '{}'::jsonb), b.top_urls, b.top_ips, b.waf_rules, b.logged_rules,
           b.ext_counters, b.auth_failures, b.image_bytes_saved, b.markdown_responses, ${dimensionValues}
    from jsonb_to_recordset(${JSON.stringify([...buckets.values()])}::jsonb) as b(
      minute timestamptz, site_id uuid, requests bigint, bytes_sent bigint, bytes_received bigint,
      cache_hits bigint, cache_misses bigint, status_codes jsonb, top_urls jsonb, top_ips jsonb, waf_rules jsonb, logged_rules jsonb,
      ext_counters jsonb, auth_failures bigint, image_bytes_saved bigint, markdown_responses bigint, ${dimensionTypes})
    join ${schema.site} on ${schema.site.id} = b.site_id and ${schema.site.clusterId} = ${node.clusterId}::uuid
    on conflict (minute, node_id, site_id) do update set
      requests = least(9007199254740991::numeric, ${t}.requests::numeric + excluded.requests),
      bytes_sent = least(9007199254740991::numeric, ${t}.bytes_sent::numeric + excluded.bytes_sent),
      bytes_received = least(9007199254740991::numeric, ${t}.bytes_received::numeric + excluded.bytes_received),
      cache_hits = least(9007199254740991::numeric, ${t}.cache_hits::numeric + excluded.cache_hits),
      cache_misses = least(9007199254740991::numeric, ${t}.cache_misses::numeric + excluded.cache_misses),
      auth_failures = least(9007199254740991::numeric, ${t}.auth_failures::numeric + excluded.auth_failures),
      image_bytes_saved = least(9007199254740991::numeric, ${t}.image_bytes_saved::numeric + excluded.image_bytes_saved),
      markdown_responses = least(9007199254740991::numeric, ${t}.markdown_responses::numeric + excluded.markdown_responses),
      top_urls = (select coalesce(jsonb_object_agg(k,n),'{}'::jsonb) from (
        select k, least(9007199254740991::numeric, coalesce((${t}.top_urls ->> k)::numeric,0)+coalesce((excluded.top_urls ->> k)::numeric,0)) as n
        from jsonb_object_keys(${t}.top_urls || excluded.top_urls) as k order by n desc,k limit 50) q),
      top_ips = (select coalesce(jsonb_object_agg(k,n),'{}'::jsonb) from (
        select k, least(9007199254740991::numeric, coalesce((${t}.top_ips ->> k)::numeric,0)+coalesce((excluded.top_ips ->> k)::numeric,0)) as n
        from jsonb_object_keys(${t}.top_ips || excluded.top_ips) as k order by n desc,k limit 50) q),
      waf_rules = (select coalesce(jsonb_object_agg(k,n),'{}'::jsonb) from (
        select k, least(9007199254740991::numeric, coalesce((${t}.waf_rules ->> k)::numeric,0)+coalesce((excluded.waf_rules ->> k)::numeric,0)) as n
        from jsonb_object_keys(${t}.waf_rules || excluded.waf_rules) as k order by n desc,k limit ${MAX_WAF_RULES}) q),
      logged_rules = (select coalesce(jsonb_object_agg(k,n),'{}'::jsonb) from (
        select k, least(9007199254740991::numeric, coalesce((${t}.logged_rules ->> k)::numeric,0)+coalesce((excluded.logged_rules ->> k)::numeric,0)) as n
        from jsonb_object_keys(${t}.logged_rules || excluded.logged_rules) as k order by n desc,k limit ${MAX_LOGGED_RULES}) q),
      ext_counters = (select coalesce(jsonb_object_agg(k,n),'{}'::jsonb) from (
        select k, least(9007199254740991::numeric, coalesce((${t}.ext_counters ->> k)::numeric,0)+coalesce((excluded.ext_counters ->> k)::numeric,0)) as n
        from jsonb_object_keys(${t}.ext_counters || excluded.ext_counters) as k order by k collate "C" limit ${MAX_EXTENSION_COUNTERS}) q),
      ${dimensionUpsert("node_minute_stats")},
      -- Sum per-status counters key by key.
      status_codes = (
        select coalesce(jsonb_object_agg(k, least(9007199254740991::numeric, coalesce((${t}.status_codes ->> k)::numeric, 0)
          + coalesce((excluded.status_codes ->> k)::numeric, 0))), '{}'::jsonb)
        from jsonb_object_keys(${t}.status_codes || excluded.status_codes) as k
      )
    returning site_id, minute
    ), dirty as (
      -- A new generation, so that a rollup reading the marker meanwhile leaves it in place.
      insert into stats_rollup_dirty (granularity,bucket,node_id,site_id)
      select distinct 'hour',date_trunc('hour',minute,'UTC'),${node.id}::uuid,site_id from stored
      union
      select distinct 'usage',to_timestamp(floor(extract(epoch from minute)/300)*300),${node.id}::uuid,site_id from stored
      on conflict (granularity,bucket,node_id,site_id) do update set generation = stats_rollup_dirty.generation + 1
    ) select site_id from stored
  `);
  const stored = new Set(result.rows.map((r) => r.site_id));
  let accepted = 0;
  for (const [siteId, n] of perSite) if (stored.has(siteId)) accepted += n;
  return accepted;
}

const dimensionList = sql.raw(DIMENSION_COLUMNS.join(", "));
const dimensionValues = sql.join(
  DIMENSION_COLUMNS.map((column) =>
    column === "top_ja3" || column === "ja3_states"
      ? sql`case when ${schema.site.aggregateJa3} then b.${sql.raw(column)} else '{}'::jsonb end`
      : sql.raw("b." + column),
  ),
  sql`, `,
);
const dimensionTypes = sql.raw(
  DIMENSION_COLUMNS.map((c) => `${c} ${c.startsWith("challenges_") ? "bigint" : "jsonb"}`).join(
    ", ",
  ),
);

/** Keep the first names in byte order, like the agent and the upsert. */
function mergeExtensionCounters(totals: Record<string, number>, incoming?: Record<string, number>) {
  if (!incoming) return totals;
  for (const [key, n] of Object.entries(incoming)) {
    if (Number.isSafeInteger(n) && n > 0 && isExtensionCounter(key))
      totals[key] = addTrafficCounter(totals[key] ?? 0, n);
  }
  const keys = Object.keys(totals);
  for (const key of keys.sort().slice(MAX_EXTENSION_COUNTERS)) delete totals[key];
  return totals;
}

/** Heavy hitters kept per site, node and minute (URLs and addresses; CRS rules below). */
const MAX_TOP = 50;
/** CRS rules kept per site, node and minute, heaviest first. */
export const MAX_WAF_RULES = 50;
/** Log rules kept per site, node and minute, heaviest first. */
export const MAX_LOGGED_RULES = 50;
/** A CRS rule id as nodes report it: a uint32 in decimal. */
const isRuleId = (value: string) => /^[1-9][0-9]{0,9}$/.test(value) && Number(value) <= 4294967295;

/** The id of a console rule (a UUID, lowercase). */
const isUuid = (value: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);

function cleanTop(
  input: Record<string, number> | undefined,
  kind: "url" | "ip" | "rule" | "id",
): Record<string, number> {
  return Object.fromEntries(
    Object.entries(input ?? {})
      .filter(
        ([value, count]) =>
          Number.isSafeInteger(count) &&
          count > 0 &&
          (kind === "ip"
            ? isIP(value) > 0
            : kind === "rule"
              ? isRuleId(value)
              : kind === "id"
                ? isUuid(value)
                : value.startsWith("/") &&
                  value.length <= 2048 &&
                  !value.includes("?") &&
                  ![...value].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)),
      )
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, kind === "rule" ? MAX_WAF_RULES : kind === "id" ? MAX_LOGGED_RULES : MAX_TOP),
  );
}
function mergeTop(left: Record<string, number>, right: Record<string, number>) {
  const values: Record<string, number> = Object.assign(Object.create(null), left);
  for (const [key, n] of Object.entries(right))
    values[key] = addTrafficCounter(values[key] ?? 0, n);
  return Object.fromEntries(
    Object.entries(values)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, MAX_TOP),
  );
}
/** One per-minute bucket of a layer-4 application as a node reports it (l4-v1). */
export interface ReportedL4MinuteStats {
  minute: Date;
  appId: string;
  sourceRefused?: number;
  listRefused?: number;
  geoRefused?: number;
  nodeRefused?: number;
  ipRefused?: number;
  capacityRefused?: number;
  waitMs?: number;
  udpDrops?: number;
  relayFailures?: number;
  directFallbacks?: number;
  relayBytes?: number;

  connections: number;
  refused: number;
  peakConcurrent: number;
  bytesReceived: number;
  bytesSent: number;
}

/**
 * Adds a node's per-minute layer-4 counters to l4_minute_stats in one
 * statement, like ingestMinuteStats: buckets of a minute and application
 * are combined first, applications outside the node's cluster (or unknown)
 * are dropped by the join, counters are summed and the concurrency peak is
 * the higher one. Returns how many of the reported buckets were accepted.
 */
export async function ingestL4MinuteStats(
  db: Executor,
  node: { id: string; clusterId: string },
  reported: ReportedL4MinuteStats[],
): Promise<number> {
  const buckets = new Map<string, Omit<ReportedL4MinuteStats, "minute"> & { minute: string }>();
  const perApp = new Map<string, number>();
  for (const s of reported.slice(0, MAX_STATS_PER_REPORT)) {
    if (!UUID_RE.test(s.appId) || Number.isNaN(s.minute.getTime())) continue;
    const counters = [
      s.connections,
      s.refused,
      s.peakConcurrent,
      s.bytesReceived,
      s.bytesSent,
      s.sourceRefused ?? 0,
      s.listRefused ?? 0,
      s.geoRefused ?? 0,
      s.nodeRefused ?? 0,
      s.ipRefused ?? 0,
      s.capacityRefused ?? 0,
      s.waitMs ?? 0,
      s.udpDrops ?? 0,
      s.relayFailures ?? 0,
      s.directFallbacks ?? 0,
      s.relayBytes ?? 0,
    ];
    if (!counters.every((n) => Number.isSafeInteger(n) && n >= 0)) continue;
    const appId = s.appId.toLowerCase();
    const minute = new Date(s.minute);
    minute.setUTCSeconds(0, 0);
    perApp.set(appId, (perApp.get(appId) ?? 0) + 1);
    const key = `${minute.getTime()}|${appId}`;
    const b = buckets.get(key);
    if (!b) {
      buckets.set(key, { ...s, appId, minute: minute.toISOString() });
      continue;
    }
    b.connections = addTrafficCounter(b.connections, s.connections);
    b.sourceRefused = addTrafficCounter(b.sourceRefused ?? 0, s.sourceRefused ?? 0);
    b.listRefused = addTrafficCounter(b.listRefused ?? 0, s.listRefused ?? 0);
    b.geoRefused = addTrafficCounter(b.geoRefused ?? 0, s.geoRefused ?? 0);
    b.nodeRefused = addTrafficCounter(b.nodeRefused ?? 0, s.nodeRefused ?? 0);
    b.ipRefused = addTrafficCounter(b.ipRefused ?? 0, s.ipRefused ?? 0);
    b.capacityRefused = addTrafficCounter(b.capacityRefused ?? 0, s.capacityRefused ?? 0);
    b.waitMs = addTrafficCounter(b.waitMs ?? 0, s.waitMs ?? 0);
    b.udpDrops = addTrafficCounter(b.udpDrops ?? 0, s.udpDrops ?? 0);
    b.relayFailures = addTrafficCounter(b.relayFailures ?? 0, s.relayFailures ?? 0);
    b.directFallbacks = addTrafficCounter(b.directFallbacks ?? 0, s.directFallbacks ?? 0);
    b.relayBytes = addTrafficCounter(b.relayBytes ?? 0, s.relayBytes ?? 0);
    b.refused = addTrafficCounter(b.refused, s.refused);
    b.peakConcurrent = Math.max(b.peakConcurrent, s.peakConcurrent);
    b.bytesReceived = addTrafficCounter(b.bytesReceived, s.bytesReceived);
    b.bytesSent = addTrafficCounter(b.bytesSent, s.bytesSent);
  }
  if (buckets.size === 0) return 0;
  await lockUsage(db);
  const t = schema.l4MinuteStats;
  const rows = [...buckets.values()].map((b) => ({
    minute: b.minute,
    app_id: b.appId,
    connections: b.connections,
    refused: b.refused,
    source_refused: b.sourceRefused ?? 0,
    list_refused: b.listRefused ?? 0,
    geo_refused: b.geoRefused ?? 0,
    node_refused: b.nodeRefused ?? 0,
    ip_refused: b.ipRefused ?? 0,
    capacity_refused: b.capacityRefused ?? 0,
    wait_ms: b.waitMs ?? 0,
    udp_drops: b.udpDrops ?? 0,
    relay_failures: b.relayFailures ?? 0,
    direct_fallbacks: b.directFallbacks ?? 0,
    relay_bytes: b.relayBytes ?? 0,
    peak_concurrent: b.peakConcurrent,
    bytes_received: b.bytesReceived,
    bytes_sent: b.bytesSent,
  }));
  const result = await db.execute<{ app_id: string }>(sql`
    insert into ${t} (minute, node_id, app_id, connections, refused, peak_concurrent, bytes_received, bytes_sent, source_refused, list_refused, geo_refused, node_refused, ip_refused, capacity_refused, wait_ms, udp_drops, relay_failures, direct_fallbacks, relay_bytes)
    select b.minute, ${node.id}::uuid, b.app_id, b.connections, b.refused, b.peak_concurrent, b.bytes_received, b.bytes_sent, b.source_refused, b.list_refused, b.geo_refused, b.node_refused, b.ip_refused, b.capacity_refused, b.wait_ms, b.udp_drops, b.relay_failures, b.direct_fallbacks, b.relay_bytes
    from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) as b(
      minute timestamptz, app_id uuid, connections bigint, refused bigint, peak_concurrent bigint,
      bytes_received bigint, bytes_sent bigint, source_refused bigint, list_refused bigint, geo_refused bigint, node_refused bigint, ip_refused bigint, capacity_refused bigint, wait_ms bigint, udp_drops bigint, relay_failures bigint, direct_fallbacks bigint, relay_bytes bigint)
    join ${schema.l4App} on ${schema.l4App.id} = b.app_id and ${schema.l4App.clusterId} = ${node.clusterId}::uuid
    on conflict (minute, node_id, app_id) do update set
      connections = least(9007199254740991::numeric, ${t}.connections::numeric + excluded.connections),
      refused = least(9007199254740991::numeric, ${t}.refused::numeric + excluded.refused),
      peak_concurrent = greatest(${t}.peak_concurrent, excluded.peak_concurrent),
      bytes_received = least(9007199254740991::numeric, ${t}.bytes_received::numeric + excluded.bytes_received),
      bytes_sent = least(9007199254740991::numeric, ${t}.bytes_sent::numeric + excluded.bytes_sent),
      source_refused = least(9007199254740991::numeric, ${t}.source_refused::numeric + excluded.source_refused),
      list_refused = least(9007199254740991::numeric, ${t}.list_refused::numeric + excluded.list_refused),
      geo_refused = least(9007199254740991::numeric, ${t}.geo_refused::numeric + excluded.geo_refused),
      node_refused = least(9007199254740991::numeric, ${t}.node_refused::numeric + excluded.node_refused),
      ip_refused = least(9007199254740991::numeric, ${t}.ip_refused::numeric + excluded.ip_refused),
      capacity_refused = least(9007199254740991::numeric, ${t}.capacity_refused::numeric + excluded.capacity_refused),
      wait_ms = least(9007199254740991::numeric, ${t}.wait_ms::numeric + excluded.wait_ms),
      udp_drops = least(9007199254740991::numeric, ${t}.udp_drops::numeric + excluded.udp_drops),
      relay_failures = least(9007199254740991::numeric, ${t}.relay_failures::numeric + excluded.relay_failures),
      direct_fallbacks = least(9007199254740991::numeric, ${t}.direct_fallbacks::numeric + excluded.direct_fallbacks),
      relay_bytes = least(9007199254740991::numeric, ${t}.relay_bytes::numeric + excluded.relay_bytes)
    returning app_id
  `);
  // Persist billing windows in the same transaction as the batch cursor. Usage survives app deletion.
  const windows = [
    ...new Map(
      rows.map((row) => {
        const start = new Date(
          Math.floor(Date.parse(row.minute) / 300_000) * 300_000,
        ).toISOString();
        return [`${row.app_id}:${start}`, { app_id: row.app_id, start }];
      }),
    ).values(),
  ];
  await db.execute(sql`
    insert into site_usage (window_start, site_id, resource_kind, requests, bytes_sent, bytes_received, revision, seq, updated_at)
    select b.start, b.app_id, 'l4', coalesce(sum(m.connections), 0), coalesce(sum(m.bytes_sent), 0), coalesce(sum(m.bytes_received), 0),
      1, nextval('site_usage_seq'), now()
    from jsonb_to_recordset(${JSON.stringify(windows)}::jsonb) as b(app_id uuid, start timestamptz)
    join l4_app a on a.id=b.app_id and a.cluster_id=${node.clusterId}::uuid
    left join l4_minute_stats m on m.app_id=b.app_id and m.minute>=b.start and m.minute<b.start+interval '5 minutes'
    group by b.start,b.app_id
    on conflict (window_start,site_id,resource_kind) do update set
      requests=excluded.requests, bytes_sent=excluded.bytes_sent, bytes_received=excluded.bytes_received,
      revision=site_usage.revision+1, seq=excluded.seq, updated_at=excluded.updated_at
    where (site_usage.requests,site_usage.bytes_sent,site_usage.bytes_received)
      is distinct from (excluded.requests,excluded.bytes_sent,excluded.bytes_received)
  `);
  const stored = new Set(result.rows.map((r) => r.app_id));
  let accepted = 0;
  for (const [appId, n] of perApp) if (stored.has(appId)) accepted += n;
  return accepted;
}

/**
 * Only the authenticated node can advance its cursor; counter and cursor
 * writes are atomic. Site and layer-4 buckets of a batch share its
 * sequence: a retried batch adds neither again.
 */
export async function ingestStatsBatch(
  db: Database,
  node: { id: string; clusterId: string },
  sequence: bigint,
  reported: ReportedMinuteStats[],
  now?: number,
  mirror?: (tx: Executor) => Promise<void>,
  l4: ReportedL4MinuteStats[] = [],
) {
  if (sequence < 1n || sequence > 9223372036854775807n)
    throw new Error("invalid statistics sequence");
  const accepted = await db.transaction(async (tx) => {
    await lockStats(tx, "shared");
    const clock = now ?? Date.now();
    const cursor = schema.nodeStatsCursor;
    await tx.insert(cursor).values({ nodeId: node.id }).onConflictDoNothing();
    const [current] = await tx
      .select()
      .from(cursor)
      .where(eq(cursor.nodeId, node.id))
      .for("update");
    if (!current) throw new Error("missing statistics cursor");
    if (sequence <= current.sequence) return 0;
    // Older buckets cannot resurrect data already removed by the retention worker.
    const cutoff = Math.floor(clock / 3600000) * 3600000 - 7 * 86400000;
    const inWindow = (s: { minute: Date }) =>
      s.minute.getTime() >= cutoff && s.minute.getTime() <= clock + 300000;
    const accepted =
      (await ingestMinuteStats(tx, node, reported.filter(inWindow))) +
      (await ingestL4MinuteStats(tx, node, l4.filter(inWindow)));
    await mirror?.(tx);
    await tx.update(cursor).set({ sequence }).where(eq(cursor.nodeId, node.id));
    return accepted;
  });
  // Network names are shared by every node: written after the batch commits, so that nodes
  // never wait on each other's statistics; a failed write waits for the next report.
  if (accepted > 0) await recordAsNames(db, reported).catch(() => undefined);
  return accepted;
}

/**
 * Names of the networks a report names (stats-dims-v1, the last one reported wins), in AS
 * order so that concurrent reports lock rows in the same order; unchanged names are not
 * written (and not locked).
 */
export async function recordAsNames(db: Executor, reported: ReportedMinuteStats[]) {
  const names = reportedAsNames(reported.slice(0, MAX_STATS_PER_REPORT).map((s) => s.dimensions));
  if (!names.length) return;
  names.sort((a, b) => a.asn - b.asn);
  const rows = sql`jsonb_to_recordset(${JSON.stringify(names)}::jsonb) as n(asn bigint, name text)`;
  await db.execute(sql`
    insert into ${schema.asnName} (asn, name, updated_at)
    select n.asn, n.name, now() from ${rows} order by n.asn
    on conflict (asn) do nothing`);
  await db.execute(sql`
    update ${schema.asnName} set name = n.name, updated_at = now()
    from (select * from ${rows} order by n.asn) n
    where ${schema.asnName.asn} = n.asn and ${schema.asnName.name} <> n.name`);
}
