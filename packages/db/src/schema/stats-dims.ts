import { bigint, jsonb } from "drizzle-orm/pg-core";

/**
 * Statistics dimensions of a minute, hour or day (stats-dims-v1, ADR-0041):
 * bounded maps of key → requests (country_bytes: bytes sent), and the
 * challenge counters. Networks and referring hosts keep the heaviest 50.
 */
export const statsDimensionColumns = () => ({
  countryRequests: jsonb("country_requests").$type<Record<string, number>>().notNull().default({}),
  countryBytes: jsonb("country_bytes").$type<Record<string, number>>().notNull().default({}),
  asns: jsonb("asns").$type<Record<string, number>>().notNull().default({}),
  referers: jsonb("referers").$type<Record<string, number>>().notNull().default({}),
  topJa3: jsonb("top_ja3").$type<Record<string, number>>().notNull().default({}),
  ja3States: jsonb("ja3_states").$type<Record<string, number>>().notNull().default({}),
  browsers: jsonb("browsers").$type<Record<string, number>>().notNull().default({}),
  oses: jsonb("oses").$type<Record<string, number>>().notNull().default({}),
  devices: jsonb("devices").$type<Record<string, number>>().notNull().default({}),
  httpVersions: jsonb("http_versions").$type<Record<string, number>>().notNull().default({}),
  tlsVersions: jsonb("tls_versions").$type<Record<string, number>>().notNull().default({}),
  blockReasons: jsonb("block_reasons").$type<Record<string, number>>().notNull().default({}),
  challengesIssued: bigint("challenges_issued", { mode: "number" }).notNull().default(0),
  challengesPassed: bigint("challenges_passed", { mode: "number" }).notNull().default(0),
  /**
   * Fetches from each origin (origin-stats-v1, ADR-0052): counters keyed
   * `<origin id>:<field>` (ORIGIN_STATS_FIELDS), at most 64 origins.
   */
  originStats: jsonb("origin_stats").$type<Record<string, number>>().notNull().default({}),
  /**
   * Challenges by kind and outcome (challenge-v3): counters keyed `<kind>:<outcome>`
   * (CHALLENGE_OUTCOME_KINDS, CHALLENGE_OUTCOMES).
   */
  challengeOutcomes: jsonb("challenge_outcomes")
    .$type<Record<string, number>>()
    .notNull()
    .default({}),
  /**
   * AI crawlers (ai-crawlers-v1, ADR-0070): counters keyed
   * `<crawler>|<verification>:<field>` (AI_CRAWLER_STATS_FIELDS), and
   * requests per `<crawler>|<path>`, the heaviest 100.
   */
  crawlerStats: jsonb("crawler_stats").$type<Record<string, number>>().notNull().default({}),
  crawlerPaths: jsonb("crawler_paths").$type<Record<string, number>>().notNull().default({}),
  /**
   * The tiered cache (tiered-cache-v1, ADR-0073): `f:<status>` fetches from
   * upper tiers by their cache status ("origin": none answered), and
   * `v:<status>` requests served to lower tiers by this node's.
   */
  tierStats: jsonb("tier_stats").$type<Record<string, number>>().notNull().default({}),
});
