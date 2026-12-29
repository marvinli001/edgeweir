import {
  AI_CRAWLER_STATS_FIELDS,
  AI_CRAWLER_VERIFICATIONS,
  BLOCK_REASONS,
  BROWSERS,
  CHALLENGE_OUTCOME_KEYS,
  DEVICES,
  JA3_PATTERN,
  JA3_STATES,
  MAX_CRAWLER_PATHS,
  MAX_CRAWLER_STATS,
  MAX_STATS_COUNTRIES,
  MAX_STATS_ORIGINS,
  MAX_STATS_TOP,
  OPERATING_SYSTEMS,
  ORIGIN_HEADER_TIME_BUCKETS,
  STATS_HTTP_VERSIONS,
  STATS_TLS_VERSIONS,
  TIER_STATUSES,
} from "@edgeweir/contract";
import { schema } from "@edgeweir/db";
import { type SQL, sql } from "drizzle-orm";
import type { AnyPgTable } from "drizzle-orm/pg-core";
import { addTrafficCounter } from "./stats-counter";

/**
 * Statistics dimensions of a minute (MinuteStats 14-24, stats-dims-v1,
 * ADR-0041 §7; 26, origin-stats-v1, ADR-0052) as nodes report them; ingestion keeps only valid keys and
 * bounded maps.
 */
export interface ReportedDimensions {
  countries?: { country: string; requests: number; bytesSent: number }[];
  asns?: { asn: number; name: string; requests: number }[];
  referers?: Record<string, number>;
  topJa3?: readonly { value: string; count: bigint }[];
  ja3States?: Record<string, number>;
  browsers?: Record<string, number>;
  oses?: Record<string, number>;
  devices?: Record<string, number>;
  httpVersions?: Record<string, number>;
  tlsVersions?: Record<string, number>;
  blockReasons?: Record<string, number>;
  challengesIssued?: number;
  challengesPassed?: number;
  /** `<kind>:<outcome>` → count (MinuteStats.challenge_outcomes, challenge-v3). */
  challengeOutcomes?: Record<string, number>;
  /** Each origin's fetches (MinuteStats.origins, origin-stats-v1, ADR-0052). */
  origins?: ReportedOrigin[];
  /** AI crawlers (MinuteStats.crawlers / crawler_paths, ai-crawlers-v1, ADR-0070). */
  crawlers?: ReportedCrawler[];
  crawlerPaths?: { crawler: string; path: string; requests: number }[];
  /** The tiered cache (MinuteStats.tier_fetches / tier_served, ADR-0073). */
  tierFetches?: Record<string, number>;
  tierServed?: Record<string, number>;
}

/** A crawler's minute as nodes report it (CrawlerCounter). */
interface ReportedCrawler {
  crawler: string;
  verification: string;
  requests: number;
  status2xx: number;
  status3xx: number;
  status4xx: number;
  status5xx: number;
  blocked: number;
  bytes: number;
  charged: number;
  chargedMicros: number;
  robots: number;
  allowed: number;
}

/** An origin's minute as nodes report it (OriginCounter). */
export interface ReportedOrigin {
  originId: string;
  requests: number;
  connectFailures: number;
  timeouts: number;
  tlsFailures: number;
  invalidResponses: number;
  serverErrors: number;
  headerTimeBuckets: number[];
  headerTimeMsSum: number;
}

/** The dimension columns of node_minute_stats / node_hour_stats / node_day_stats. */
export interface DimensionBucket {
  country_requests: Record<string, number>;
  country_bytes: Record<string, number>;
  asns: Record<string, number>;
  referers: Record<string, number>;
  top_ja3: Record<string, number>;
  ja3_states: Record<string, number>;
  browsers: Record<string, number>;
  oses: Record<string, number>;
  devices: Record<string, number>;
  http_versions: Record<string, number>;
  tls_versions: Record<string, number>;
  block_reasons: Record<string, number>;
  challenges_issued: number;
  challenges_passed: number;
  /** `<origin id>:<field>` → count (ORIGIN_STATS_FIELDS), at most MAX_STATS_ORIGINS origins. */
  origin_stats: Record<string, number>;
  /** `<kind>:<outcome>` → count (CHALLENGE_OUTCOME_KEYS). */
  challenge_outcomes: Record<string, number>;
  /** `<crawler>|<verification>:<field>` → count (AI_CRAWLER_STATS_FIELDS), at most MAX_CRAWLER_STATS pairs. */
  crawler_stats: Record<string, number>;
  /** `<crawler>|<path>` → requests, the heaviest MAX_CRAWLER_PATHS. */
  crawler_paths: Record<string, number>;
  /** `f:<status>` / `v:<status>` → count (TIER_STATUSES). */
  tier_stats: Record<string, number>;
}

/** Map columns and how many keys a bucket keeps (null: the key list bounds them). */
export const DIMENSION_MAPS = [
  // Bounded by the key space (two letters or ""): one report keeps the heaviest
  // MAX_STATS_COUNTRIES by requests, with their bytes.
  ["country_requests", null],
  ["country_bytes", null],
  ["asns", MAX_STATS_TOP],
  ["referers", MAX_STATS_TOP],
  ["top_ja3", MAX_STATS_TOP],
  ["ja3_states", null],
  ["browsers", null],
  ["oses", null],
  ["devices", null],
  ["http_versions", null],
  ["tls_versions", null],
  ["block_reasons", null],
  // Bounded by origin group, including SQL upserts and rollups.
  ["origin_stats", null],
  // Bounded by the key list (CHALLENGE_OUTCOME_KEYS).
  ["challenge_outcomes", null],
  // Bounded by crawler/verification group, including SQL upserts and rollups.
  ["crawler_stats", null],
  ["crawler_paths", MAX_CRAWLER_PATHS],
  // Bounded by TIER_STATUSES (two kinds of nine statuses).
  ["tier_stats", null],
] as const satisfies readonly (readonly [keyof DimensionBucket, number | null])[];
export const DIMENSION_COUNTERS = ["challenges_issued", "challenges_passed"] as const;
export const DIMENSION_COLUMNS = [
  ...DIMENSION_MAPS.map(([column]) => column),
  ...DIMENSION_COUNTERS,
] as const;

const KEYS: Record<string, ReadonlySet<string>> = {
  browsers: new Set(BROWSERS),
  oses: new Set(OPERATING_SYSTEMS),
  devices: new Set(DEVICES),
  http_versions: new Set(STATS_HTTP_VERSIONS),
  tls_versions: new Set(STATS_TLS_VERSIONS),
  block_reasons: new Set(BLOCK_REASONS),
  challenge_outcomes: new Set(CHALLENGE_OUTCOME_KEYS),
};
const COUNTRY_RE = /^(?:[A-Z]{2})?$/;
/** Referring hosts as nodes report them: lowercase labels of letters, digits, "-" and "_". */
const HOST_RE =
  /^(?=.{1,253}$)(?:[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?\.)*[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/;
const isCount = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) > 0;
/** Names nodes report for a network: control characters dropped, at most 128 characters. */
const cleanAsName = (name: string) =>
  name
    .replace(/\p{Cc}/gu, "")
    .trim()
    .slice(0, 128);

const TIER_STATUS_SET: ReadonlySet<string> = new Set(TIER_STATUSES);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const CRAWLER_RE = /^[a-z0-9-]{1,40}$/;
const VERIFICATIONS: ReadonlySet<string> = new Set(AI_CRAWLER_VERIFICATIONS);
/** Paths as nodes report them: absolute, printable, without a query, at most 256 bytes. */
const isCrawlerPath = (path: string) =>
  path.startsWith("/") && path.length <= 256 && !path.includes("?") && !/\p{Cc}/u.test(path);

/** crawler_stats keeping the MAX_CRAWLER_STATS pairs with the most requests (ties by key). */
function crawlersBounded(values: Record<string, number>): Record<string, number> {
  const requests = new Map<string, number>();
  for (const [key, n] of Object.entries(values)) {
    const at = key.lastIndexOf(":");
    const pair = key.slice(0, at);
    if (!requests.has(pair)) requests.set(pair, 0);
    if (key.slice(at + 1) === "n") requests.set(pair, n);
  }
  if (requests.size <= MAX_CRAWLER_STATS) return values;
  const kept = new Set(
    [...requests]
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
      .slice(0, MAX_CRAWLER_STATS)
      .map(([pair]) => pair),
  );
  return Object.fromEntries(
    Object.entries(values).filter(([key]) => kept.has(key.slice(0, key.lastIndexOf(":")))),
  );
}

/** origin_stats keeping the MAX_STATS_ORIGINS origins with the most attempts (ties by id). */
function originsBounded(values: Record<string, number>): Record<string, number> {
  const attempts = new Map<string, number>();
  for (const [key, n] of Object.entries(values)) {
    const at = key.lastIndexOf(":");
    const id = key.slice(0, at);
    if (!attempts.has(id)) attempts.set(id, 0);
    if (key.slice(at + 1) === "n") attempts.set(id, n);
  }
  if (attempts.size <= MAX_STATS_ORIGINS) return values;
  const kept = new Set(
    [...attempts]
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
      .slice(0, MAX_STATS_ORIGINS)
      .map(([id]) => id),
  );
  return Object.fromEntries(
    Object.entries(values).filter(([key]) => kept.has(key.slice(0, key.lastIndexOf(":")))),
  );
}

/** Heaviest `limit` entries (ties by key), all when limit is null. */
function bounded(values: Record<string, number>, limit: number | null) {
  const entries = Object.entries(values).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  return Object.fromEntries(limit === null ? entries : entries.slice(0, limit));
}
function add(target: Record<string, number>, key: string, n: number) {
  target[key] = addTrafficCounter(target[key] ?? 0, n);
}

/** A node's dimensions as stored, with invalid keys and counts dropped. */
export function cleanDimensions(
  input: ReportedDimensions | undefined,
  requests = 0,
): DimensionBucket {
  const d = input ?? {};
  const out: DimensionBucket = {
    country_requests: Object.create(null),
    country_bytes: Object.create(null),
    asns: Object.create(null),
    referers: Object.create(null),
    top_ja3: Object.create(null),
    ja3_states: Object.create(null),
    browsers: Object.create(null),
    oses: Object.create(null),
    devices: Object.create(null),
    http_versions: Object.create(null),
    tls_versions: Object.create(null),
    block_reasons: Object.create(null),
    origin_stats: Object.create(null),
    challenge_outcomes: Object.create(null),
    crawler_stats: Object.create(null),
    crawler_paths: Object.create(null),
    tier_stats: Object.create(null),
    challenges_issued:
      Number.isSafeInteger(d.challengesIssued) && (d.challengesIssued ?? 0) > 0
        ? (d.challengesIssued as number)
        : 0,
    challenges_passed:
      Number.isSafeInteger(d.challengesPassed) && (d.challengesPassed ?? 0) > 0
        ? (d.challengesPassed as number)
        : 0,
  };
  let remaining = requests;
  for (const state of JA3_STATES) {
    const n = d.ja3States?.[state];
    if (!isCount(n) || n > remaining) continue;
    out.ja3_states[state] = n;
    remaining -= n;
  }
  if (remaining) add(out.ja3_states, "incomplete", remaining);
  const present = out.ja3_states.present ?? 0;
  for (const { value, count } of d.topJa3?.slice(0, MAX_STATS_TOP) ?? []) {
    const n = Number(count);
    if (JA3_PATTERN.test(value) && isCount(n) && n <= present) out.top_ja3[value] = n;
  }
  for (const c of d.countries ?? []) {
    if (!COUNTRY_RE.test(c.country) || !isCount(c.requests)) continue;
    add(out.country_requests, c.country, c.requests);
    if (isCount(c.bytesSent)) add(out.country_bytes, c.country, c.bytesSent);
  }
  for (const a of d.asns ?? []) {
    if (!Number.isInteger(a.asn) || a.asn < 1 || a.asn > 4294967295 || !isCount(a.requests))
      continue;
    add(out.asns, String(a.asn), a.requests);
  }
  for (const [host, n] of Object.entries(d.referers ?? {}))
    if (HOST_RE.test(host) && isCount(n)) add(out.referers, host, n);
  const keyed = [
    ["browsers", d.browsers],
    ["oses", d.oses],
    ["devices", d.devices],
    ["http_versions", d.httpVersions],
    ["tls_versions", d.tlsVersions],
    ["block_reasons", d.blockReasons],
    ["challenge_outcomes", d.challengeOutcomes],
  ] as const;
  for (const [column, values] of keyed)
    for (const [key, n] of Object.entries(values ?? {}))
      if (KEYS[column]?.has(key) && isCount(n)) add(out[column], key, n);
  for (const o of d.origins ?? []) {
    if (!UUID_RE.test(o.originId) || !isCount(o.requests)) continue;
    const counters: [string, number][] = [
      ["n", o.requests],
      ["cf", o.connectFailures],
      ["to", o.timeouts],
      ["tls", o.tlsFailures],
      ["inv", o.invalidResponses],
      ["e5", o.serverErrors],
    ];
    // Header times only with one bucket per bound and one above.
    if (o.headerTimeBuckets?.length === ORIGIN_HEADER_TIME_BUCKETS) {
      counters.push(["ms", o.headerTimeMsSum]);
      o.headerTimeBuckets.forEach((n, i) => {
        counters.push([`h${i}`, n]);
      });
    }
    for (const [field, n] of counters)
      if (isCount(n)) add(out.origin_stats, `${o.originId}:${field}`, n);
  }
  for (const c of d.crawlers ?? []) {
    if (!CRAWLER_RE.test(c.crawler) || !VERIFICATIONS.has(c.verification) || !isCount(c.requests))
      continue;
    const values = [
      c.requests,
      c.status2xx,
      c.status3xx,
      c.status4xx,
      c.status5xx,
      c.blocked,
      c.bytes,
      c.charged,
      c.chargedMicros,
      c.robots,
      c.allowed,
    ];
    AI_CRAWLER_STATS_FIELDS.forEach((field, i) => {
      const n = values[i];
      if (isCount(n)) add(out.crawler_stats, `${c.crawler}|${c.verification}:${field}`, n);
    });
  }
  for (const p of d.crawlerPaths ?? [])
    if (CRAWLER_RE.test(p.crawler) && isCrawlerPath(p.path) && isCount(p.requests))
      add(out.crawler_paths, `${p.crawler}|${p.path}`, p.requests);
  for (const [kind, values] of [
    ["f", d.tierFetches],
    ["v", d.tierServed],
  ] as const)
    for (const [status, n] of Object.entries(values ?? {}))
      if (TIER_STATUS_SET.has(status) && isCount(n)) add(out.tier_stats, `${kind}:${status}`, n);
  for (const [column, limit] of DIMENSION_MAPS) out[column] = bounded(out[column], limit);
  out.origin_stats = originsBounded(out.origin_stats);
  out.crawler_stats = crawlersBounded(out.crawler_stats);
  out.country_requests = bounded(out.country_requests, MAX_STATS_COUNTRIES);
  out.country_bytes = Object.fromEntries(
    Object.entries(out.country_bytes).filter(([country]) => country in out.country_requests),
  );
  return out;
}

/** Adds b's dimensions to a's (two buckets of one minute and site in a report). */
export function mergeDimensions(a: DimensionBucket, b: DimensionBucket): DimensionBucket {
  const out = { ...a };
  for (const [column, limit] of DIMENSION_MAPS) {
    const values: Record<string, number> = Object.assign(Object.create(null), a[column]);
    for (const [key, n] of Object.entries(b[column])) add(values, key, n);
    out[column] = bounded(values, limit);
  }
  for (const column of DIMENSION_COUNTERS) out[column] = addTrafficCounter(a[column], b[column]);
  out.origin_stats = originsBounded(out.origin_stats);
  out.crawler_stats = crawlersBounded(out.crawler_stats);
  return out;
}

/** Networks' names from a report, for asn_name (the last name per network wins). */
export function reportedAsNames(reported: (ReportedDimensions | undefined)[]) {
  const names = new Map<number, string>();
  for (const d of reported)
    for (const a of d?.asns ?? []) {
      const name = cleanAsName(a.name ?? "");
      if (Number.isInteger(a.asn) && a.asn >= 1 && a.asn <= 4294967295 && name)
        names.set(a.asn, name);
    }
  return [...names].map(([asn, name]) => ({ asn, name }));
}

const SATURATE = "9007199254740991::numeric";

function aggregateMap(column: string, values: SQL, limit: number | null): SQL {
  const groups =
    column === "origin_stats"
      ? MAX_STATS_ORIGINS
      : column === "crawler_stats"
        ? MAX_CRAWLER_STATS
        : null;
  if (groups !== null)
    return sql`with summed as (${values}), kept as (
      select split_part(k, ':', 1) as id from summed group by id
      order by coalesce(max(n) filter (where right(k, 2) = ':n'), 0) desc, id limit ${sql.raw(String(groups))}
    ) select coalesce(jsonb_object_agg(k,n),'{}'::jsonb) from summed
      where split_part(k, ':', 1) in (select id from kept)`;
  return sql`select coalesce(jsonb_object_agg(k,n),'{}'::jsonb) from (
    ${values} order by n desc,k${sql.raw(limit === null ? "" : ` limit ${limit}`)}) q`;
}

/** Ingestion's `on conflict ... do update` assignments: maps summed key by key, counters saturated. */
export function dimensionUpsert(table: string): SQL {
  const maps = DIMENSION_MAPS.map(
    ([c, limit]) =>
      sql`${sql.raw(c)} = (${aggregateMap(
        c,
        sql.raw(`
        select k, least(${SATURATE}, coalesce((${table}.${c} ->> k)::numeric,0)+coalesce((excluded.${c} ->> k)::numeric,0)) as n
        from jsonb_object_keys(${table}.${c} || excluded.${c}) as k`),
        limit,
      )})`,
  );
  const counters = DIMENSION_COUNTERS.map((c) =>
    sql.raw(`${c} = least(${SATURATE}, ${table}.${c}::numeric + excluded.${c})`),
  );
  // Column and table names are constants of this module.
  return sql.join([...maps, ...counters], sql`,\n`);
}

/** A rollup's aggregates of the dimension columns over `source` rows matching `where`. */
export function dimensionRollup(source: AnyPgTable, where: SQL): SQL {
  const parts = DIMENSION_MAPS.map(([c, limit]) =>
    c === "top_ja3" && source === schema.nodeHourStats
      ? sql`'{}'::jsonb`
      : sql`(${aggregateMap(c, sql`select entry.key as k,least(${sql.raw(SATURATE)},sum(entry.value::numeric)) as n from ${source},lateral jsonb_each_text(${sql.raw(c)}) entry where ${where} group by entry.key`, limit)})`,
  );
  const counters = DIMENSION_COUNTERS.map(
    (c) => sql`least(${sql.raw(SATURATE)},coalesce(sum(${sql.raw(c)}),0))`,
  );
  return sql.join([...parts, ...counters], sql`,`);
}
