import type {
  AnalyticsRange,
  Traffic,
  TrafficBreakdown,
  TrafficBreakdownInput,
  TrafficTopItem,
  TrafficTotals,
} from "@edgeweir/contract";
import { type Database, schema } from "@edgeweir/db";
import { and, desc, eq, gte, inArray, lt, type SQL, type SQLWrapper, sql } from "drizzle-orm";

/** Window length and point width of each range (60–168 points). */
export const RANGES: Record<AnalyticsRange, { seconds: number; bucketSeconds: number }> = {
  "1h": { seconds: 3_600, bucketSeconds: 60 },
  "6h": { seconds: 21_600, bucketSeconds: 300 },
  "24h": { seconds: 86_400, bucketSeconds: 600 },
  "7d": { seconds: 604_800, bucketSeconds: 3_600 },
  "30d": { seconds: 2_592_000, bucketSeconds: 21_600 },
};

/**
 * The current window ends with the bucket that contains `now` (still filling up); the previous
 * window is the same length right before it. Buckets are aligned to the Unix epoch.
 */
export function rangeWindow(range: AnalyticsRange, now = Date.now()) {
  const { seconds, bucketSeconds } = RANGES[range];
  const bucketMs = bucketSeconds * 1000;
  const last = Math.floor(now / bucketMs) * bucketMs;
  const from = last - (seconds / bucketSeconds - 1) * bucketMs;
  return {
    bucketSeconds,
    from: new Date(from),
    end: new Date(last + bucketMs),
    previousFrom: new Date(from - seconds * 1000),
  };
}

export type StatsSource = typeof schema.nodeMinuteStats | typeof schema.trafficHourStats;
const stats = schema.nodeMinuteStats;
/** Minute rows for short ranges, hourly rollups (with the pending minutes) for 7d and 30d. */
export const sourceFor = (range: AnalyticsRange): StatsSource =>
  range === "7d" || range === "30d" ? schema.trafficHourStats : schema.nodeMinuteStats;

const sum = (expression: SQLWrapper) =>
  sql<number>`coalesce(sum(${expression}), 0)::bigint`.mapWith(Number);

/** Responses of one status class ("2" → 2xx) in a row's per-code counters. */
const statusClass = (stats: StatsSource, digit: 2 | 3 | 4 | 5) =>
  sum(
    sql`(select sum(value::bigint) from jsonb_each_text(${stats.statusCodes}) where key like ${sql.raw(`'${digit}%'`)})`,
  );

const counterFields = (stats: StatsSource) => ({
  requests: sum(stats.requests),
  bytesSent: sum(stats.bytesSent),
  bytesReceived: sum(stats.bytesReceived),
  cacheHits: sum(stats.cacheHits),
  cacheMisses: sum(stats.cacheMisses),
  status2xx: statusClass(stats, 2),
  status3xx: statusClass(stats, 3),
  status4xx: statusClass(stats, 4),
  status5xx: statusClass(stats, 5),
});
const counters = counterFields(stats);

type Counters = { [K in keyof typeof counters]: number };

const zero = (): Counters => ({
  requests: 0,
  bytesSent: 0,
  bytesReceived: 0,
  cacheHits: 0,
  cacheMisses: 0,
  status2xx: 0,
  status3xx: 0,
  status4xx: 0,
  status5xx: 0,
});

function totalsOf(points: Counters[], bucketSeconds: number): TrafficTotals {
  const totals = { ...zero(), peakBytesPerSecond: 0 };
  for (const point of points) {
    for (const key of Object.keys(counters) as (keyof Counters)[]) totals[key] += point[key];
    totals.peakBytesPerSecond = Math.max(
      totals.peakBytesPerSecond,
      point.bytesSent / bucketSeconds,
    );
  }
  return totals;
}

/** Epoch seconds of the bucket a row's minute falls in. */
export function bucketOf(bucketSeconds: number, stats: StatsSource = schema.nodeMinuteStats) {
  // A fixed literal from RANGES, so the expression renders the same in SELECT and GROUP BY.
  return sql<number>`extract(epoch from date_bin(${sql.raw(`'${bucketSeconds} seconds'`)}::interval, ${stats.minute}, timestamptz 'epoch'))::bigint`;
}

/**
 * Bucketed traffic of every site (or one site) over a range, plus totals of the range and of the
 * period before it. Buckets without statistics are filled with zeros.
 */
export async function trafficSeries(
  db: Database,
  query: { range: AnalyticsRange; siteId?: string },
  now = Date.now(),
): Promise<Traffic> {
  const stats = sourceFor(query.range);
  const window = rangeWindow(query.range, now);
  const { bucketSeconds } = window;
  const counters = counterFields(stats);
  const bucket = bucketOf(bucketSeconds, stats);
  const rows = await db
    .select({ bucket: bucket.mapWith(Number), ...counters })
    .from(stats)
    .innerJoin(schema.site, eq(schema.site.id, stats.siteId))
    .where(
      and(
        gte(stats.minute, window.previousFrom),
        lt(stats.minute, window.end),
        query.siteId ? eq(stats.siteId, query.siteId) : undefined,
      ),
    )
    .groupBy(sql`1`)
    .orderBy(sql`1`);

  const byBucket = new Map(rows.map(({ bucket, ...rest }) => [bucket * 1000, rest]));
  const bucketMs = bucketSeconds * 1000;
  const series = (start: Date, end: Date) => {
    const points: (Counters & { time: number })[] = [];
    for (let t = start.getTime(); t < end.getTime(); t += bucketMs) {
      points.push({ time: t, ...(byBucket.get(t) ?? zero()) });
    }
    return points;
  };
  const current = series(window.from, window.end);
  const previous = series(window.previousFrom, window.from);
  return {
    range: query.range,
    bucketSeconds,
    from: window.from.toISOString(),
    to: new Date(Math.min(now, window.end.getTime())).toISOString(),
    points: current.map((p) => ({
      ...p,
      time: new Date(p.time).toISOString(),
      sampled: byBucket.has(p.time),
    })),
    totals: totalsOf(current, bucketSeconds),
    previous: totalsOf(previous, bucketSeconds),
  };
}

/** L4 byte totals share the site's range and buckets without becoming HTTP requests. */
export async function l4TrafficSeries(
  db: Database,
  query: { range: AnalyticsRange; appId?: string; from?: string; to?: string },
  now = Date.now(),
): Promise<Traffic> {
  const window = rangeWindow(query.range, now);
  const { bucketSeconds } = window;
  const minute = query.range === "1h";
  const source = minute ? sql`l4_minute_stats` : sql`site_usage`;
  const time = minute ? sql`minute` : sql`window_start`;
  const resource = minute ? sql`app_id` : sql`site_id`;
  const result = await db.execute<{
    bucket: string;
    bytes_sent: string;
    bytes_received: string;
  }>(sql`
    select date_bin(${`${bucketSeconds} seconds`}::interval, ${time}, timestamptz 'epoch') as bucket,
      coalesce(sum(bytes_sent),0)::text as bytes_sent, coalesce(sum(bytes_received),0)::text as bytes_received
    from ${source} where ${time}>=${window.previousFrom.toISOString()}::timestamptz
      and ${time}<${window.end.toISOString()}::timestamptz
      ${minute ? sql`` : sql`and resource_kind='l4'`}
      ${query.appId ? sql`and ${resource}=${query.appId}::uuid` : sql``}
      ${query.from ? sql`and ${time}>=${query.from}::timestamptz` : sql``}
      ${query.to ? sql`and ${time}<${query.to}::timestamptz` : sql``}
    group by 1 order by 1
  `);
  const byTime = new Map(result.rows.map((row) => [new Date(row.bucket).getTime(), row]));
  const series = (from: Date, to: Date) => {
    const points: (Counters & { time: string; sampled: boolean })[] = [];
    for (let at = from.getTime(); at < to.getTime(); at += bucketSeconds * 1000) {
      const row = byTime.get(at);
      points.push({
        ...zero(),
        time: new Date(at).toISOString(),
        sampled: !!row,
        bytesSent: Number(row?.bytes_sent ?? 0),
        bytesReceived: Number(row?.bytes_received ?? 0),
      });
    }
    return points;
  };
  const current = series(window.from, window.end),
    previous = series(window.previousFrom, window.from);
  return {
    range: query.range,
    bucketSeconds,
    from: window.from.toISOString(),
    to: new Date(Math.min(now, window.end.getTime())).toISOString(),
    points: current,
    totals: totalsOf(current, bucketSeconds),
    previous: totalsOf(previous, bucketSeconds),
  };
}

const topFields = (stats: StatsSource) => ({
  requests: sum(stats.requests),
  bytesSent: sum(stats.bytesSent),
  cacheHits: sum(stats.cacheHits),
  cacheMisses: sum(stats.cacheMisses),
});

/** Sites with the most requests over the range. */
export async function topSites(
  db: Database,
  query: { range: AnalyticsRange; limit: number },
  now = Date.now(),
): Promise<TrafficTopItem[]> {
  const stats = sourceFor(query.range);
  const window = rangeWindow(query.range, now);
  const topColumns = topFields(stats);
  return db
    .select({
      id: schema.site.id,
      name: schema.site.name,
      parentId: schema.cluster.id,
      parentName: schema.cluster.name,
      ...topColumns,
    })
    .from(stats)
    .innerJoin(schema.site, eq(schema.site.id, stats.siteId))
    .innerJoin(schema.cluster, eq(schema.cluster.id, schema.site.clusterId))
    .where(and(gte(stats.minute, window.from), lt(stats.minute, window.end)))
    .groupBy(schema.site.id, schema.cluster.id)
    .orderBy(desc(topColumns.requests), schema.site.name)
    .limit(query.limit);
}

/** Nodes with the most requests over the range (platform-wide). */
export async function topNodes(
  db: Database,
  query: { range: AnalyticsRange; limit: number },
  now = Date.now(),
): Promise<TrafficTopItem[]> {
  const stats = sourceFor(query.range);
  const window = rangeWindow(query.range, now);
  const topColumns = topFields(stats);
  return db
    .select({
      id: schema.node.id,
      name: schema.node.name,
      parentId: schema.cluster.id,
      parentName: schema.cluster.name,
      ...topColumns,
    })
    .from(stats)
    .innerJoin(schema.node, eq(schema.node.id, stats.nodeId))
    .innerJoin(schema.cluster, eq(schema.cluster.id, schema.node.clusterId))
    .where(and(gte(stats.minute, window.from), lt(stats.minute, window.end)))
    .groupBy(schema.node.id, schema.cluster.id)
    .orderBy(desc(topColumns.requests), schema.node.name)
    .limit(query.limit);
}

/**
 * The sites, nodes or status codes with the most requests (or bytes sent) over a range, each with
 * its per-bucket series, plus the metric over everything the breakdown covers.
 */
export async function trafficBreakdown(
  db: Database,
  query: Omit<TrafficBreakdownInput, "range" | "metric" | "limit"> &
    Required<Pick<TrafficBreakdownInput, "range" | "metric" | "limit">>,
  now = Date.now(),
): Promise<TrafficBreakdown> {
  const stats = sourceFor(query.range);
  const window = rangeWindow(query.range, now);
  const bucketMs = window.bucketSeconds * 1000;
  const times: number[] = [];
  for (let t = window.from.getTime(); t < window.end.getTime(); t += bucketMs) times.push(t);
  const index = new Map(times.map((t, i) => [t, i]));
  const where = and(
    gte(stats.minute, window.from),
    lt(stats.minute, window.end),
    query.siteId ? eq(stats.siteId, query.siteId) : undefined,
  );
  const result = await (query.by === "status"
    ? keyedBreakdown(db, where, window.bucketSeconds, stats.statusCodes, query.statusClass, stats)
    : query.by === "block_reason"
      ? keyedBreakdown(db, where, window.bucketSeconds, stats.blockReasons, undefined, stats)
      : entityBreakdown(
          db,
          where,
          window.bucketSeconds,
          query.by,
          query.metric,
          query.limit,
          stats,
        ));

  const seriesOf = (rows: { bucket: number; value: number }[]) => {
    const series = times.map(() => 0);
    for (const row of rows) {
      const i = index.get(row.bucket * 1000);
      if (i !== undefined) series[i] = (series[i] ?? 0) + row.value;
    }
    return series;
  };
  const totalSeries = seriesOf(result.totals);
  return {
    range: query.range,
    bucketSeconds: window.bucketSeconds,
    from: window.from.toISOString(),
    to: new Date(Math.min(now, window.end.getTime())).toISOString(),
    times: times.map((t) => new Date(t).toISOString()),
    items: result.items.slice(0, query.limit).map((item) => ({
      ...item,
      series: seriesOf(result.points.filter((p) => p.id === item.id)),
    })),
    total: totalSeries.reduce((a, b) => a + b, 0),
    totalSeries,
  };
}

interface BreakdownRows {
  /** Ranked, largest first. */
  items: {
    id: string;
    name: string;
    parentId: string | null;
    parentName: string | null;
    total: number;
  }[];
  points: { bucket: number; id: string; value: number }[];
  totals: { bucket: number; value: number }[];
}

/** Sites or nodes: rank over the range, then fetch the leaders' buckets and the totals. */
async function entityBreakdown(
  db: Database,
  where: SQL | undefined,
  bucketSeconds: number,
  by: "site" | "node",
  metric: "requests" | "bytesSent",
  limit: number,
  stats: StatsSource,
): Promise<BreakdownRows> {
  const value = sum(metric === "requests" ? stats.requests : stats.bytesSent);
  const bucket = bucketOf(bucketSeconds, stats).mapWith(Number);
  const key = by === "site" ? stats.siteId : stats.nodeId;
  const items =
    by === "site"
      ? await db
          .select({
            id: schema.site.id,
            name: schema.site.name,
            parentId: schema.cluster.id,
            parentName: schema.cluster.name,
            total: value,
          })
          .from(stats)
          .innerJoin(schema.site, eq(schema.site.id, stats.siteId))
          .innerJoin(schema.cluster, eq(schema.cluster.id, schema.site.clusterId))
          .where(where)
          .groupBy(schema.site.id, schema.cluster.id)
          .having(sql`${value} > 0`)
          .orderBy(desc(value), schema.site.name)
          .limit(limit)
      : await db
          .select({
            id: schema.node.id,
            name: schema.node.name,
            parentId: schema.cluster.id,
            parentName: schema.cluster.name,
            total: value,
          })
          .from(stats)
          .innerJoin(schema.site, eq(schema.site.id, stats.siteId))
          .innerJoin(schema.node, eq(schema.node.id, stats.nodeId))
          .innerJoin(schema.cluster, eq(schema.cluster.id, schema.node.clusterId))
          .where(where)
          .groupBy(schema.node.id, schema.cluster.id)
          .having(sql`${value} > 0`)
          .orderBy(desc(value), schema.node.name)
          .limit(limit);
  const [points, totals] = await Promise.all([
    items.length === 0
      ? []
      : db
          .select({ bucket, id: key, value })
          .from(stats)
          .innerJoin(schema.site, eq(schema.site.id, stats.siteId))
          .where(
            and(
              where,
              inArray(
                key,
                items.map((i) => i.id),
              ),
            ),
          )
          .groupBy(sql`1`, sql`2`),
    db
      .select({ bucket, value })
      .from(stats)
      .innerJoin(schema.site, eq(schema.site.id, stats.siteId))
      .where(where)
      .groupBy(sql`1`),
  ]);
  return { items, points, totals };
}

/**
 * Status codes or block reasons: one pass over each row's per-key counters (a jsonb map), ranked
 * here. `statusClass` keeps the codes that start with the digit.
 */
async function keyedBreakdown(
  db: Database,
  where: SQL | undefined,
  bucketSeconds: number,
  counters: SQLWrapper,
  statusClass: number | undefined,
  stats: StatsSource,
): Promise<BreakdownRows> {
  const classFilter =
    statusClass === undefined ? sql`` : sql` and code.key like ${`${statusClass}%`}`;
  const result = await db.execute<{
    bucket: string | number;
    code: string;
    value: string | number;
  }>(
    sql`select ${bucketOf(bucketSeconds, stats)} as bucket, code.key as code, sum(code.value::bigint)::bigint as value
      from ${stats}
      inner join ${schema.site} on ${schema.site.id} = ${stats.siteId}
      cross join lateral jsonb_each_text(${counters}) as code(key, value)
      where ${where ?? sql`true`}${classFilter}
      group by 1, 2`,
  );
  const points = result.rows.map((row) => ({
    bucket: Number(row.bucket),
    id: row.code,
    value: Number(row.value),
  }));
  const byCode = new Map<string, number>();
  const byBucket = new Map<number, number>();
  for (const p of points) {
    byCode.set(p.id, (byCode.get(p.id) ?? 0) + p.value);
    byBucket.set(p.bucket, (byBucket.get(p.bucket) ?? 0) + p.value);
  }
  const items = [...byCode]
    .filter(([, total]) => total > 0)
    .map(([code, total]) => ({ id: code, name: code, parentId: null, parentName: null, total }))
    .sort((a, b) => b.total - a.total || a.id.localeCompare(b.id));
  const totals = [...byBucket].map(([bucket, value]) => ({ bucket, value }));
  return { items, points, totals };
}

/** Bounded heavy hitters from node pre-aggregation, always marked approximate. */
export async function topRequests(
  db: Database,
  query: { range: AnalyticsRange; siteId?: string; by: "url" | "ip"; limit: number },
  now = Date.now(),
) {
  const stats = sourceFor(query.range),
    window = rangeWindow(query.range, now);
  const column = query.by === "url" ? stats.topUrls : stats.topIps;
  const where = and(
    gte(stats.minute, window.from),
    lt(stats.minute, window.end),
    query.siteId ? eq(stats.siteId, query.siteId) : undefined,
  );
  const result = await db.execute<{
    value: string;
    requests: string | number;
  }>(sql`select entry.key as value,sum(entry.value::bigint)::bigint as requests from ${stats}
   inner join ${schema.site} on ${schema.site.id}=${stats.siteId}
   cross join lateral jsonb_each_text(${column}) entry
   where ${where ?? sql`true`} group by entry.key order by requests desc,value limit ${query.limit}`);
  return {
    approximate: true as const,
    items: result.rows.map((row) => ({ value: row.value, requests: Number(row.requests) })),
  };
}
