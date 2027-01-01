/**
 * Whether a node that reports `supported` provides `feature`. Nodes report
 * geoip-city-v1 for country data; newer ones add geoip-country-v1 and report
 * subdivisions (a City MMDB) separately as geoip-subdivision-v1. Before that,
 * geoip-city-v1 always came from a City MMDB, so it implies subdivisions.
 */
export function nodeSupportsFeature(supported: readonly string[], feature: string): boolean {
  if (feature === "geoip-subdivision-v1" && !supported.includes("geoip-country-v1"))
    return supported.includes("geoip-city-v1");
  return supported.includes(feature);
}

/**
 * Task features: a node without them cannot run the task at all, so the
 * console refuses such tasks while an active node of an affected cluster
 * lacks the feature (they never enter a configuration's requiredFeatures).
 * purge-tag-v1: PurgeType HOST and TAG, and the Cache-Tag index.
 */
export const PURGE_TAG_FEATURE = "purge-tag-v1";
/** prefetch-v2: prefetch device variants (PrefetchTarget.variant) and sitemap tasks. */
export const PREFETCH_V2_FEATURE = "prefetch-v2";
/**
 * probe-health-v1: the edge listeners answer GET /.edgeweir/health before
 * any site lookup (HTTPS with SNI health.edgeweir.invalid). Probes request
 * it (HTTP/HTTPS probe targets) only when every active node of a cluster
 * reports the feature; otherwise they open TCP connections.
 */
export const PROBE_HEALTH_FEATURE = "probe-health-v1";
/** metrics-v1: ReportStatusRequest.metrics (CPU, load, memory, egress, connections). */
export const METRICS_FEATURE = "metrics-v1";
/**
 * rule-log-v1: MinuteStats.logged_rules, the matches of rules with the log
 * action per rule and minute. Nodes without it only write their own error
 * log, so a cluster's counts are partial while one of them is active.
 */
export const RULE_LOG_FEATURE = "rule-log-v1";
/**
 * stats-dims-v1: MinuteStats countries, networks, referring hosts, user
 * agent classes, HTTP and TLS versions, block reasons and challenges
 * (ADR-0041). A cluster's dimensions are partial while an active node
 * lacks it.
 */
export const STATS_DIMS_FEATURE = "stats-dims-v1";
/**
 * origin-stats-v1: MinuteStats.origins, each origin's fetches per minute
 * (ADR-0052). A site's origin quality is partial while an active node of
 * its cluster lacks it.
 */
export const ORIGIN_STATS_FEATURE = "origin-stats-v1";
/**
 * l4-v1: layer-4 applications (NodeConfig.l4_apps, required by
 * configurations with applications) and their statistics
 * (ReportStatsV2Request.l4_stats).
 */
export const L4_FEATURE = "l4-v1";
export const L4_ACCESS = "l4-access-v1";
export const L4_BANDWIDTH = { tcp: "l4-bandwidth-tcp-v1", udp: "l4-bandwidth-udp-v1" } as const;
export const L4_RELAY = { tcp: "l4-relay-tcp-v1", udp: "l4-relay-udp-v1" } as const;
/**
 * cache-zone-v1: per-node cache zone sizes (CacheZone.node_sizes, required
 * by configurations where a node has its own size) and the cache usage in
 * heartbeats. A node's own size waits until every active node of its
 * cluster reports it.
 */
export const CACHE_ZONE_FEATURE = "cache-zone-v1";
/**
 * auth-identity-headers-v1: Site.auth_identity_headers, the identity
 * headers of disabled and former access authentication rules removed from
 * every request (proto v1.1.0). Never required: older nodes remove those of
 * the enabled rules only.
 */
export const AUTH_IDENTITY_HEADERS_FEATURE = "auth-identity-headers-v1";
/**
 * certificate-isolation-v1: a certificate a node cannot load is left out of
 * the revision, which applies otherwise, and reported
 * (ReportStatusRequest.certificate_failures, proto v1.1.0). Never required:
 * older nodes fail the whole revision.
 */
export const CERTIFICATE_ISOLATION_FEATURE = "certificate-isolation-v1";
/**
 * encoded-path-exemptions-v1: Site.encoded_path_exemptions, raw paths with
 * "%2F" or ";" path parameters under a listed prefix compared as an origin
 * may read them and cached (proto v1.6.0). Never required: older nodes keep
 * treating such paths as ambiguous (every scope, no exemption, no cache).
 */
export const ENCODED_PATHS_FEATURE = "encoded-path-exemptions-v1";
/**
 * Features of the node release with security fixes no configuration
 * requires (path scopes ignoring ASCII case, identity headers of former
 * rules, body limits without Content-Length, certificate isolation): an
 * online node without one of them is recommended for an upgrade.
 */
const RECOMMENDED_NODE_FEATURES = [
  AUTH_IDENTITY_HEADERS_FEATURE,
  CERTIFICATE_ISOLATION_FEATURE,
] as const;

/** Whether a node that reports `supported` lacks a recommended feature (needs an upgrade soon). */
export function nodeUpgradeRecommended(supported: readonly string[]): boolean {
  return RECOMMENDED_NODE_FEATURES.some((feature) => !supported.includes(feature));
}
/**
 * channel-follow-v1: heartbeats (and a probe's rounds) report the node
 * channel address in use (ChannelStatus) and take the address the console
 * gives out; the agent checks it (CheckChannel) before it switches.
 */
export const CHANNEL_FOLLOW_FEATURE = "channel-follow-v1";

/**
 * node-logs-v1: the node uploads its warnings, errors and events
 * (ReportNodeLogs, ADR-0050). Nothing is sent to the node for it, so it is
 * never required; the node's logs view tells older nodes apart.
 */
export const NODE_LOGS_FEATURE = "node-logs-v1";

/**
 * debug-logs-v1: the node keeps a debug log buffer in memory and answers a
 * DebugLogsTask with UploadDebugLogs (ADR-0050). Never required: pulling
 * from a node without it is refused.
 */
export const NODE_DEBUG_LOGS_FEATURE = "debug-logs-v1";
/**
 * decommission-v1: DecommissionTask (proto v1.8.0). The node reports the
 * task succeeded, then stops serving and forgets its identity; the console
 * deletes it (ADR-0067).
 */
export const NODE_DECOMMISSION_FEATURE = "decommission-v1";
/**
 * ai-crawlers-v1: AI crawl control (ADR-0070): Site.ai_crawl (required by
 * configurations that use it), crawler tagging of access logs and
 * MinuteStats.crawlers / crawler_paths. A site's crawler counts are partial
 * while an active node of its cluster lacks it.
 */
export const AI_CRAWLERS_FEATURE = "ai-crawlers-v1";

/** Advertised only with the matching installed inbound rules and transaction support. */
export const WAF_CATEGORY_FEATURE = "waf-categories-crs-4-29-0-v1";
export const WAF_OBSERVE_FEATURE = "waf-observe-crs-4-29-0-v1";

export const OBS_FEATURE = "origin-obs-v1";
export const STREAM_POLICIES_FEATURE = "stream-policies-v1";
export const JA3_FEATURE = "ja3-v1";

/** All three local puzzles, same-level alternatives and wrong-answer-only penalties. */
export const CHALLENGE_V4_FEATURE = "challenge-v4";
export const BUILTIN_CHALLENGE_FEATURES = [
  "challenge-v1",
  "challenge-v3",
  CHALLENGE_V4_FEATURE,
] as const;
