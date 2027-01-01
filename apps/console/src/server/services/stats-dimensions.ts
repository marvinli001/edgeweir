import {
  CHALLENGE_OUTCOME_KINDS,
  CHALLENGE_OUTCOMES,
  JA3_FEATURE,
  MAX_STATS_COUNTRIES,
  MAX_STATS_TOP,
  nodeSupportsFeature,
  PUZZLE_KINDS,
  PUZZLE_OUTCOMES,
  STATS_DIMS_FEATURE,
  type StatsDimensions,
  type StatsDimensionsInput,
} from "@edgeweir/contract";
import { type Database, schema } from "@edgeweir/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import { rangeWindow, sourceFor } from "./analytics";
import { findSite } from "./sites";
import { MAX_TRAFFIC_COUNTER } from "./stats-counter";
import { DIMENSION_COUNTERS, DIMENSION_MAPS } from "./stats-dims";

type Counts = Map<string, number>;

/**
 * A site's (or every site's) statistics dimensions over a range: one pass over
 * the minute rows (24 hours and less) or the hourly rollups with the pending
 * minutes (7 and 30 days), summed key by key (saturating), networks and
 * referring hosts trimmed to the heaviest 50.
 */
export async function statsDimensions(
  db: Database,
  input: StatsDimensionsInput,
  now = Date.now(),
): Promise<StatsDimensions> {
  const stats = sourceFor(input.range);
  const window = rangeWindow(input.range, now);
  const where = and(
    sql`${stats.minute} >= ${window.from.toISOString()}::timestamptz`,
    sql`${stats.minute} < ${window.end.toISOString()}::timestamptz`,
    input.siteId ? eq(stats.siteId, input.siteId) : undefined,
  );
  const dimensions = DIMENSION_MAPS.filter(
    ([c]) => input.siteId || (c !== "top_ja3" && c !== "ja3_states"),
  );
  const columns = sql.raw([...dimensions.map(([c]) => c), ...DIMENSION_COUNTERS].join(", "));
  // Constant column names; one statement with a branch per dimension.
  const branches = [
    ...dimensions.map(
      ([c]) =>
        `(select '${c}' as d, e.key as k, least(${MAX_TRAFFIC_COUNTER}::numeric, sum(e.value::numeric))::text as n from r cross join lateral jsonb_each_text(r.${c}) e group by e.key${c === "top_ja3" ? " order by sum(e.value::numeric) desc, e.key limit " + MAX_STATS_TOP : ""})`,
    ),
    ...DIMENSION_COUNTERS.map(
      (c) =>
        `select '${c}' as d, '' as k, least(${MAX_TRAFFIC_COUNTER}::numeric, coalesce(sum(r.${c}), 0))::text as n from r`,
    ),
  ].join(" union all ");
  const result = await db.execute<{ d: string; k: string; n: string }>(sql`
    with r as (
      select ${columns} from ${stats}
      inner join ${schema.site} on ${schema.site.id} = ${stats.siteId}
      where ${where ?? sql`true`}
    ) ${sql.raw(branches)}`);
  const maps = new Map<string, Counts>();
  for (const row of result.rows) {
    const m = maps.get(row.d) ?? new Map<string, number>();
    maps.set(row.d, m);
    m.set(row.k, Number(row.n));
  }
  const ranked = (column: string, limit?: number) =>
    [...(maps.get(column) ?? new Map<string, number>())]
      .filter(([, n]) => n > 0)
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
      .slice(0, limit);
  const keyed = (column: string) => ranked(column).map(([key, requests]) => ({ key, requests }));
  const bytes = maps.get("country_bytes") ?? new Map<string, number>();
  const asns = ranked("asns", MAX_STATS_TOP).map(([asn, requests]) => ({
    asn: Number(asn),
    requests,
  }));
  const names = asns.length
    ? await db
        .select({ asn: schema.asnName.asn, name: schema.asnName.name })
        .from(schema.asnName)
        .where(
          inArray(
            schema.asnName.asn,
            asns.map((a) => a.asn),
          ),
        )
    : [];
  const nameOf = new Map(names.map((n) => [n.asn, n.name]));
  const site = input.siteId ? await findSite(db, input.siteId) : null;
  const nodes = await db
    .select({ features: schema.node.supportedFeatures })
    .from(schema.node)
    .where(
      and(
        eq(schema.node.status, "active"),
        site ? eq(schema.node.clusterId, site.clusterId) : undefined,
      ),
    );
  const states = keyed("ja3_states");
  const samples = states.reduce((sum, entry) => sum + entry.requests, 0);
  const present = maps.get("ja3_states")?.get("present") ?? 0;
  return {
    countries: ranked("country_requests", MAX_STATS_COUNTRIES).map(([country, requests]) => ({
      country,
      requests,
      bytesSent: bytes.get(country) ?? 0,
    })),
    asns: asns.map((a) => ({ ...a, name: nameOf.get(a.asn) ?? "" })),
    referers: ranked("referers", MAX_STATS_TOP).map(([host, requests]) => ({ host, requests })),
    browsers: keyed("browsers"),
    oses: keyed("oses"),
    devices: keyed("devices"),
    httpVersions: keyed("http_versions"),
    tlsVersions: keyed("tls_versions"),
    ja3: site
      ? {
          top: keyed("top_ja3"),
          enabled: site.aggregateJa3,
          approximate: true,
          states,
          samples,
          coverage: samples ? present / samples : null,
          missingRate: samples ? (samples - present) / samples : null,
          unsupportedNodes: nodes.filter((n) => !nodeSupportsFeature(n.features, JA3_FEATURE))
            .length,
        }
      : null,
    blockReasons: keyed("block_reasons"),
    challenges: {
      issued: maps.get("challenges_issued")?.get("") ?? 0,
      passed: maps.get("challenges_passed")?.get("") ?? 0,
      byKind: challengeOutcomesByKind(maps.get("challenge_outcomes")),
    },
    unsupportedNodes: nodes.filter((n) => !nodeSupportsFeature(n.features, STATS_DIMS_FEATURE))
      .length,
  };
}

/** Each challenge kind's outcomes (challenge_outcomes keys `<kind>:<outcome>`), kinds with none left out. */
function challengeOutcomesByKind(counts: Counts | undefined) {
  return CHALLENGE_OUTCOME_KINDS.flatMap((kind) => {
    const at = (outcome: string) => counts?.get(`${kind}:${outcome}`) ?? 0;
    const row = {
      kind,
      issued: at("issued"),
      passed: at("passed"),
      failed: at("failed"),
      escalated: at("escalated"),
      fallback: at("fallback"),
    };
    const puzzle = PUZZLE_KINDS.some((k) => k === kind)
      ? (Object.fromEntries(PUZZLE_OUTCOMES.map((key) => [key, at(key)])) as Record<
          (typeof PUZZLE_OUTCOMES)[number],
          number
        >)
      : undefined;
    return CHALLENGE_OUTCOMES.some((outcome) => row[outcome] > 0) ||
      (puzzle && Object.values(puzzle).some(Boolean))
      ? [{ ...row, puzzle }]
      : [];
  });
}
