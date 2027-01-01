import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  bigserial,
  boolean,
  customType,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  real,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { user } from "./auth";
import { certificate } from "./certificates";
import { statsDimensionColumns } from "./stats-dims";

const bytea = customType<{ data: Uint8Array; driverData: Buffer | Uint8Array }>({
  dataType: () => "bytea",
  toDriver: (value) => Buffer.from(value.buffer, value.byteOffset, value.byteLength),
  fromDriver: (value) => new Uint8Array(value),
});

const createdAt = () => timestamp("created_at", { withTimezone: true }).defaultNow().notNull();
const updatedAt = () =>
  timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull();

/** A cluster is a set of edge nodes that share one NodeConfig revision stream. */
/**
 * How a cluster's HTTP(S) listeners find the client address (null:
 * direct). mode proxy_protocol | header; trustedCidrs and header for header,
 * dropForwardedFor for direct.
 */
export interface ClusterClientIp {
  mode: "direct" | "proxy_protocol" | "header";
  trustedCidrs: string[];
  header: string;
  dropForwardedFor: boolean;
}

/**
 * How a cluster's nodes answer hosts no site serves and requests by node IP
 * or without a Host (null: the platform's unknown host page for both, scan
 * protection off). page | close (444) | site (the cluster's default site).
 */
export interface ClusterUnknownHosts {
  unknownHost: "page" | "close" | "site";
  ipAccess: "page" | "close" | "site";
  /** Unknown SNI gets the default site's certificate (unknownHost site only). */
  defaultCertificate: boolean;
  /** Scan protection: ban an address after more than `threshold` requests in 60 s. */
  scan: { enabled: boolean; threshold: number; banSeconds: number };
}

/**
 * Per-client TCP connection limits the cluster's nodes enforce in the kernel
 * (null: never set). perIp concurrent connections and newPerSecond new
 * connections per second (with burst), each 0 when off; ports null: the
 * cluster's listener and TCP layer-4 application ports, else the ranges.
 */
export interface ClusterConnectionLimits {
  /** Off keeps the values for switching back. */
  enabled: boolean;
  perIp: number;
  newPerSecond: number;
  burst: number;
  ports: { start: number; end: number }[] | null;
}

export const cluster = pgTable("cluster", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull().unique(),
  description: text("description").notNull().default(""),
  /** HTTP and HTTPS ports the nodes listen on besides 80 and 443, sorted. */
  l4RelayPool: jsonb("l4_relay_pool").$type<{ port: number; nodeIds: string[] }>(),
  extraHttpPorts: integer("extra_http_ports").array().notNull().default(sql`'{}'::integer[]`),
  extraHttpsPorts: integer("extra_https_ports").array().notNull().default(sql`'{}'::integer[]`),
  /** The client address setting; null is direct. */
  clientIp: jsonb("client_ip").$type<ClusterClientIp>(),
  /** Handling of unknown hosts and node IP access; null: the defaults. */
  unknownHosts: jsonb("unknown_hosts").$type<ClusterUnknownHosts>(),
  /** Kernel connection limits per client; null: none. */
  connectionLimits: jsonb("connection_limits").$type<ClusterConnectionLimits>(),
  /**
   * The site unknown hosts or node IP access may be handed to (an enabled
   * site of this cluster); cleared when the site is deleted.
   */
  defaultSiteId: uuid("default_site_id").references((): AnyPgColumn => site.id, {
    onDelete: "set null",
  }),
  /** Cache zone size of every node in GiB (1-65536); node.cache_max_size_gb overrides it. */
  cacheMaxSizeGb: integer("cache_max_size_gb").notNull().default(10),
  /** Cached objects not requested for this many days are removed (1-90). */
  cacheInactiveDays: integer("cache_inactive_days").notNull().default(7),
  /**
   * Which probe results decide reachability (internal | external | all | any);
   * null: the global probe setting.
   */
  probeMode: text("probe_mode"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

/** Platform-wide region dictionary (e.g. "cn-east"), used by node groups and later scheduling. */
export const region = pgTable("region", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  /** Stable lowercase code, unique across the platform. */
  code: text("code").notNull().unique(),
  createdAt: createdAt(),
});

/** Node groups partition a cluster, e.g. canary nodes that receive revisions first. */
export const nodeGroup = pgTable(
  "node_group",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    clusterId: uuid("cluster_id")
      .notNull()
      .references(() => cluster.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    regionId: uuid("region_id").references(() => region.id, { onDelete: "set null" }),
    isDefault: boolean("is_default").notNull().default(false),
    isCanary: boolean("is_canary").notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("node_group_cluster_name_uq").on(t.clusterId, t.name)],
);

/** How a node holds the dynamic bans (ReportStatus.bans). uint64 values are decimal strings. */
export interface NodeBanStatus {
  appliedSequence: string;
  entries: number;
  capacity: number;
  /** Manual bans the node could not hold (at most 100 ids). */
  unappliedIds: string[];
  unapplied: number;
  kernelEntries: number;
  autoEvicted: string;
  reportedAt: string;
  /** Connection limits enforced in the kernel (conn-limit-v1), and why not. */
  connectionLimitsActive?: boolean;
  connectionLimitsError?: string;
}

/**
 * The node channel address a node or probe uses: what it reports
 * (ChannelStatus, channel-follow-v1; absent for older agents) and what the
 * console saw of its latest connection (TLS server name, "" when it sent
 * none, e.g. for an IP address; whether it came through the WebSocket
 * entry).
 */
export interface NodeChannelData {
  reported?: {
    url: string;
    serverName: string;
    fallbackUrl: string;
    fallbackServerName: string;
    onFallback: boolean;
    source: "enroll" | "console" | "command";
    switchedAt: string | null;
    error: { code: string; message: string; url: string; serverName: string; at: string } | null;
  };
  observed: { serverName: string; webSocket: boolean; at: string };
}

/** Disk usage of a node's cache zones as last measured (ReportStatusRequest.cache_usage). */
export interface NodeCacheUsage {
  zones: { name: string; usedBytes: number; maxBytes: number; measuredAt: string }[];
  reportedAt: string;
}

/**
 * A certificate of a node's applied revision the node could not load
 * (ReportStatusRequest.certificate_failures, certificate-isolation-v1).
 */
export interface NodeCertificateFailure {
  certificateId: string;
  /** The fingerprint the revision names. */
  fingerprint: string;
  /** invalid_material, fingerprint_mismatch or unavailable. */
  reason: "invalid_material" | "fingerprint_mismatch" | "unavailable";
  /** The node's detail, at most 256 characters. */
  message: string;
  /** The earlier material the node still serves; "" when none (handshakes refused). */
  servingFingerprint: string;
}

export interface NetworkCountersData {
  bootId: string;
  sampledAt: string;
  interfaces: { name: string; bytesReceived: string; bytesSent: string }[];
}
export interface NodeTrafficLimitData {
  bytesLimit: string;
  interfaces: string[];
  bytesReceived: string;
  bytesSent: string;
  startedAt: string;
  reachedAt: string | null;
  measuredAt: string;
  baseline: NetworkCountersData;
}

/** Host metrics of a node's last heartbeat (ReportStatusRequest.metrics, metrics-v1). */
export interface NodeMetricsData {
  cpuPercent: number;
  load1: number;
  load5: number;
  load15: number;
  memoryUsedBytes: number;
  memoryTotalBytes: number;
  egressBps: number;
  network?: NetworkCountersData;
  activeConnections: number;
  reportedAt: string;
}

/** Where a node's public address is (ReportStatusRequest.location). */
export interface NodeLocationData {
  address: string;
  country: string;
  subdivision: string;
  latitude: number | null;
  longitude: number | null;
  reportedAt: string;
}

/**
 * CC mitigation level of one site on a node (ReportStatus.security): sites
 * above normal, or at normal with escalated paths.
 */
export interface NodeSiteSecurity {
  siteId: string;
  /** normal | cookie302 | js | pow | captcha */
  level: string;
  /** Paths challenged above the site's level. */
  escalatedPaths: number;
}

/** One extension's state on a node (extensions-v1). */
export interface NodeExtensionStatus {
  id: string;
  version: string;
  sha256: string;
  state: string;
  message: string;
  faults: number;
  trips: number;
  /** ExtensionStatus.details_json as an object (version 1.1); absent when none was valid. */
  details?: Record<string, unknown>;
}

export const node = pgTable(
  "node",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    clusterId: uuid("cluster_id")
      .notNull()
      .references(() => cluster.id, { onDelete: "restrict" }),
    nodeGroupId: uuid("node_group_id").references(() => nodeGroup.id, { onDelete: "set null" }),
    name: text("name").notNull(),
    hostname: text("hostname").notNull().default(""),
    /** active | disabled */
    status: text("status").notNull().default("active"),
    agentVersion: text("agent_version").notNull().default(""),
    supportedFeatures: text("supported_features").array().notNull().default(sql`'{}'::text[]`),
    engine: text("engine").notNull().default(""),
    engineVersion: text("engine_version").notNull().default(""),
    os: text("os").notNull().default(""),
    arch: text("arch").notNull().default(""),
    certSerial: text("cert_serial"),
    certFingerprint: text("cert_fingerprint"),
    certNotAfter: timestamp("cert_not_after", { withTimezone: true }),
    /**
     * The certificate a renewal replaced, still accepted until the node first
     * authenticates with the new one (a node that fails to install it keeps
     * working with the old one).
     */
    previousCertSerial: text("previous_cert_serial"),
    enrolledAt: timestamp("enrolled_at", { withTimezone: true }),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    /**
     * Source address of the node's enrollment and latest heartbeat
     * connection: the node's public address behind NAT, or a proxy's.
     * Shown and offered as a scheduling address, never used on its own.
     */
    remoteAddress: text("remote_address"),
    /**
     * Why the node channel last refused this node's own client certificate
     * (an OpenSSL verify code such as CERT_HAS_EXPIRED), and when; at most
     * once a minute. Current while newer than lastSeenAt.
     */
    lastAuthError: text("last_auth_error"),
    lastAuthErrorAt: timestamp("last_auth_error_at", { withTimezone: true }),
    /** Last BanStatus the node reported; null for nodes without dynamic bans. */
    banStatus: jsonb("ban_status").$type<NodeBanStatus>(),
    /** Sites above the normal CC level in the last heartbeat. */
    securityState: jsonb("security_state").$type<NodeSiteSecurity[]>().notNull().default([]),
    /** Host metrics of the last heartbeat; null until a node with metrics-v1 reports. */
    metrics: jsonb("metrics").$type<NodeMetricsData>(),
    trafficLimit: jsonb("traffic_limit").$type<NodeTrafficLimitData>(),
    /** The node also probes the others from its node group's region (ReportStatusResponse.probe). */
    probeEnabled: boolean("probe_enabled").notNull().default(false),
    /** Cache zone size of this node in GiB; null uses the cluster's (cache-zone-v1). */
    cacheMaxSizeGb: integer("cache_max_size_gb"),
    /** Cache usage of the last heartbeat that carried one; null until then. */
    cacheUsage: jsonb("cache_usage").$type<NodeCacheUsage>(),
    /** The node channel address of the last heartbeat; null before the first since it was added. */
    channel: jsonb("channel").$type<NodeChannelData>(),
    /**
     * How far the node's clock is ahead of the console's (ms, negative:
     * behind) and when the node reported it; null for nodes before v1.5.0.
     */
    clockOffsetMs: integer("clock_offset_ms"),
    clockMeasuredAt: timestamp("clock_measured_at", { withTimezone: true }),
    /**
     * Where the node placed ReportStatusResponse.locate_address with its
     * GeoIP databases, as last reported; null before a node since v1.6.2
     * reports it.
     */
    location: jsonb("location").$type<NodeLocationData>(),
    /**
     * Hex SHA-256 of the SubjectPublicKeyInfo of the node's key, set at
     * enrollment and renewal: an Enroll with a CSR of the same key returns
     * this node instead of a new one (ADR-0067).
     */
    keySha256: text("key_sha256"),
    /** NodeInfo.machine_id (a hint that two nodes share a machine), "" when not reported. */
    machineId: text("machine_id").notNull().default(""),
    /**
     * Decommission (decommission-v1, ADR-0067): when the operator asked, the
     * id the DecommissionTask is handed out with, and why the node's last one
     * failed. The node is deleted once it reports the task SUCCEEDED.
     */
    decommissionRequestedAt: timestamp("decommission_requested_at", { withTimezone: true }),
    decommissionTaskId: uuid("decommission_task_id"),
    decommissionError: text("decommission_error"),
    /** Extension states of the last heartbeat (ReportStatusRequest.extensions). */
    extensionStatus: jsonb("extension_status").$type<NodeExtensionStatus[]>().notNull().default([]),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("node_cluster_idx").on(t.clusterId),
    uniqueIndex("node_key_sha256_idx").on(t.keySha256),
  ],
);

export const nodeIp = pgTable(
  "node_ip",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    nodeId: uuid("node_id")
      .notNull()
      .references(() => node.id, { onDelete: "cascade" }),
    address: text("address").notNull(),
    /** reported (by the agent) | configured (by the operator) | public | private */
    kind: text("kind").notNull().default("reported"),
    /**
     * reported: the agent's interface addresses (replaced every heartbeat);
     * configured: scheduling addresses the operator set, which DNS and probes
     * use instead of the reported ones.
     */
    source: text("source").notNull().default("reported"),
    /** Scheduling level of a configured address: 0 primary, positive levels are backups. */
    level: integer("level").notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("node_ip_node_source_address_uq").on(t.nodeId, t.source, t.address)],
);

/** Single-use node enrollment tokens. Only the SHA-256 of the token is stored. */
export const enrollmentToken = pgTable(
  "enrollment_token",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    clusterId: uuid("cluster_id")
      .notNull()
      .references(() => cluster.id, { onDelete: "cascade" }),
    nodeGroupId: uuid("node_group_id").references(() => nodeGroup.id, { onDelete: "set null" }),
    tokenHash: text("token_hash").notNull().unique(),
    tokenPrefix: text("token_prefix").notNull(),
    nodeName: text("node_name").notNull().default(""),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    usedByNodeId: uuid("used_by_node_id").references(() => node.id, { onDelete: "set null" }),
    createdByUserId: text("created_by_user_id").references(() => user.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [index("enrollment_token_cluster_idx").on(t.clusterId)],
);

export const site = pgTable(
  "site",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    clusterId: uuid("cluster_id")
      .notNull()
      .references(() => cluster.id, { onDelete: "restrict" }),
    name: text("name").notNull(),
    /** A disabled site is not shipped to nodes. */
    enabled: boolean("enabled").notNull().default(true),
    /** Bumped to purge every cached object of the site. */
    logSampleRate: integer("log_sample_rate").notNull().default(0),
    /** Access log options (access-logs-v2): always log blocked requests, query strings, headers, peers. */
    logBlocked: boolean("log_blocked").notNull().default(false),
    logQuery: boolean("log_query").notNull().default(false),
    logHeaders: text("log_headers").array().notNull().default(sql`'{}'`),
    logPeer: boolean("log_peer").notNull().default(false),
    logJa3: boolean("log_ja3").notNull().default(false),
    aggregateJa3: boolean("aggregate_ja3").notNull().default(false),
    /**
     * WebP / AVIF conversion of cached images (contract `imageConvertSettings`,
     * image-convert-v1); `{}` means never set (off, the defaults).
     */
    imageConvert: jsonb("image_convert").$type<Record<string, unknown>>().notNull().default({}),
    /**
     * Markdown for Agents (contract `markdownSettings`, markdown-v1); `{}`
     * means never set (off, the defaults).
     */
    markdown: jsonb("markdown").$type<Record<string, unknown>>().notNull().default({}),
    apiSecurity: jsonb("api_security").$type<Record<string, unknown>>().notNull().default({}),
    cacheGeneration: bigint("cache_generation", { mode: "number" }).notNull().default(1),
    /** Cache key policy (contract `cacheKeyPolicy`); `{}` means the defaults. */
    cacheKey: jsonb("cache_key").$type<Record<string, unknown>>().notNull().default({}),
    /** Fetch and cache cacheable responses in slices (Range requests). */
    rangeSlice: boolean("range_slice").notNull().default(false),
    /** Forward the origin's Cache-Tag response header to clients. */
    keepCacheTag: boolean("keep_cache_tag").notNull().default(false),
    /** Proxy WebSocket upgrades to the origin. */
    websocket: boolean("websocket").notNull().default(true),
    /** Error pages (site_error_page) also replace origin responses with their status. */
    interceptOriginErrors: boolean("intercept_origin_errors").notNull().default(false),
    /** When the error pages were last saved; null until then. */
    errorPagesUpdatedAt: timestamp("error_pages_updated_at", { withTimezone: true }),
    certificateId: uuid("certificate_id").references(() => certificate.id, {
      onDelete: "restrict",
    }),
    tlsSettings: jsonb("tls_settings").$type<Record<string, unknown>>().notNull().default({}),
    /** Listener ports the site is served on (HTTPS ones with a certificate), sorted. */
    httpPorts: integer("http_ports").array().notNull().default(sql`'{80}'::integer[]`),
    httpsPorts: integer("https_ports").array().notNull().default(sql`'{443}'::integer[]`),
    /** Send no X-Cache header to clients. */
    hideXCache: boolean("hide_x_cache").notNull().default(false),
    /** The PURGE method (its key: site_secret kind purge_key). */
    purgeMethod: boolean("purge_method").notNull().default(false),
    /** Maintenance mode (contract `maintenance`), kept while off; `{}` means the defaults. */
    maintenance: jsonb("maintenance").$type<Record<string, unknown>>().notNull().default({}),
    /** When the maintenance settings were last saved; null until then. */
    maintenanceUpdatedAt: timestamp("maintenance_updated_at", { withTimezone: true }),
    /**
     * When development mode ends (Site.development_mode, nodes honour it on
     * their own clock); null while off. The worker clears it once it has
     * passed (`development-mode.expire`).
     */
    developmentModeUntil: timestamp("development_mode_until", { withTimezone: true }),
    /** When the access authentication rules were last saved; null until then. */
    authUpdatedAt: timestamp("auth_updated_at", { withTimezone: true }),
    /**
     * The identity headers (lowercase) the site's access authentication
     * rules set, as ever saved, oldest first: those of the current rules and
     * at most 64 of former ones. Nodes remove them from every request
     * (Site.auth_identity_headers), so a disabled or deleted rule's header
     * never reaches the origin from a visitor.
     */
    authIdentityHeaders: text("auth_identity_headers").array().notNull().default(sql`'{}'::text[]`),
    /**
     * Access control (contract `accessControlSettings` without siteLists):
     * hotlink, userAgents, cors, geo, websocket, securityHeaders; `{}` means
     * the defaults (all off).
     */
    accessControl: jsonb("access_control").$type<Record<string, unknown>>().notNull().default({}),
    /** IP lists whose addresses get 403 on this site (ADR-0039). */
    blockListIds: uuid("block_list_ids").array().notNull().default(sql`'{}'::uuid[]`),
    /** IP lists whose addresses skip this site's block lists, bans, geo, hotlink, user agents and challenges. */
    allowListIds: uuid("allow_list_ids").array().notNull().default(sql`'{}'::uuid[]`),
    /** When the access control was last saved; null until then. */
    accessControlUpdatedAt: timestamp("access_control_updated_at", { withTimezone: true }),
    /** Charset of text responses (contract `charsetSettings`); `{}` means off. */
    charset: jsonb("charset").$type<Record<string, unknown>>().notNull().default({}),
    /**
     * The site's tiered cache (contract `siteTieredCache`, ADR-0073); null
     * follows the console-wide setting (system_setting tiered_cache).
     */
    tieredCache: jsonb("tiered_cache").$type<Record<string, unknown>>(),
    /** Largest request body by Content-Length in bytes; 0 means no limit. */
    requestBodyLimit: bigint("request_body_limit", { mode: "number" })
      .notNull()
      .default(104_857_600),
    /** Largest request body by Content-Length the rules read (rules-body-v1), 1024 to 1048576. */
    rulesBodyLimit: integer("rules_body_limit").notNull().default(65_536),
    /**
     * First label of the site's CNAME target `<prefix>.<cluster domain>`:
     * 8 random characters for new sites, the site id for sites created
     * before CNAME prefixes. Unique across sites and layer-4 applications.
     */
    cnamePrefix: text("cname_prefix").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("site_cluster_idx").on(t.clusterId),
    uniqueIndex("site_cname_prefix_uq").on(t.cnamePrefix),
  ],
);

/**
 * Secrets of a site other than origin credentials: the key of the PURGE
 * method (kind purge_key). Envelope-encrypted with the master key (purpose
 * site_secret.secret_envelope, bound to the row); only nodes of the site's
 * cluster receive it, over the mTLS node channel (GetOriginCredentials).
 */
export const siteSecret = pgTable(
  "site_secret",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    siteId: uuid("site_id")
      .notNull()
      .references(() => site.id, { onDelete: "cascade" }),
    /** purge_key */
    kind: text("kind").notNull(),
    /** JSON envelope of the secret. Never plaintext. */
    secretEnvelope: text("secret_envelope").notNull(),
    /** Bumped when the secret changes; part of the compiled configuration. */
    version: integer("version").notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("site_secret_site_kind_uq").on(t.siteId, t.kind)],
);

/**
 * A site's access authentication rules (ADR-0038), at most 16, in order
 * (position 0-15). settings holds the kind's settings without secrets
 * (Basic user names included); the secret (Basic users with their password
 * hashes, URL signing keys) is envelope-encrypted with the master key
 * (purpose site_auth_rule.secret_envelope, bound to the rule id), and only
 * nodes of the site's cluster receive it, over the mTLS node channel
 * (GetOriginCredentials).
 */
export const siteAuthRule = pgTable(
  "site_auth_rule",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    siteId: uuid("site_id")
      .notNull()
      .references(() => site.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    /** basic, forward, url_a, url_b, url_c or url_d */
    kind: text("kind").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    /** domains, pathPrefixes, extensions, excludePathPrefixes */
    scope: jsonb("scope").$type<Record<string, unknown>>().notNull().default({}),
    settings: jsonb("settings").$type<Record<string, unknown>>().notNull().default({}),
    /** JSON envelope of the rule's secret; null for forward rules. Never plaintext. */
    secretEnvelope: text("secret_envelope"),
    /** Bumped when the secret changes; part of the compiled configuration. */
    secretVersion: integer("secret_version").notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("site_auth_rule_site_position_uq").on(t.siteId, t.position)],
);

/**
 * A site's certificates after the first (site.certificate_id), at most 3,
 * in the site's order (position 1-3). Every domain of the site is covered by
 * at least one of its certificates; nodes pick the one covering the SNI.
 */
export const siteCertificate = pgTable(
  "site_certificate",
  {
    siteId: uuid("site_id")
      .notNull()
      .references(() => site.id, { onDelete: "cascade" }),
    certificateId: uuid("certificate_id")
      .notNull()
      .references(() => certificate.id, { onDelete: "restrict" }),
    /** 1-3 */
    position: integer("position").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.siteId, t.certificateId] }),
    uniqueIndex("site_certificate_position_uq").on(t.siteId, t.position),
    index("site_certificate_certificate_idx").on(t.certificateId),
  ],
);

/** Sites a user starred; they lead the site list on the console home. */
export const siteStar = pgTable(
  "site_star",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    siteId: uuid("site_id")
      .notNull()
      .references(() => site.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.siteId] }), index("site_star_site_idx").on(t.siteId)],
);

/**
 * Cards a user hid on the console home (`overview`) and on every site's statistics (`site`),
 * by card id (contract hidden-cards.ts); ids a later version drops are ignored on read.
 */
export const hiddenCards = pgTable("hidden_cards", {
  userId: text("user_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  overview: text("overview").array().notNull().default(sql`'{}'::text[]`),
  site: text("site").array().notNull().default(sql`'{}'::text[]`),
  updatedAt: updatedAt(),
});

/**
 * A tag sites carry (ADR-0042): 1-32 characters, unique regardless of case
 * (`key`: the name NFC-normalized and in lower case). Tags stay until they
 * are deleted, also without sites. Only the console uses them: they never
 * reach nodes.
 */
export const tag = pgTable(
  "tag",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    key: text("key").notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("tag_key_uq").on(t.key)],
);

/** The tags of a site, at most 10. */
export const siteTag = pgTable(
  "site_tag",
  {
    siteId: uuid("site_id")
      .notNull()
      .references(() => site.id, { onDelete: "cascade" }),
    tagId: uuid("tag_id")
      .notNull()
      .references(() => tag.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.siteId, t.tagId] }), index("site_tag_tag_idx").on(t.tagId)],
);

export const cacheGuard = pgTable(
  "cache_guard",
  {
    siteId: uuid("site_id")
      .notNull()
      .references(() => site.id, { onDelete: "cascade" }),
    extensionId: text("extension_id").notNull(),
    header: text("header").notNull(),
    member: text("member").notNull(),
    generation: text("generation").notNull(),
    activation: text("activation").notNull().default(""),
  },
  (t) => [
    primaryKey({ columns: [t.siteId, t.extensionId] }),
    uniqueIndex("cache_guard_marker").on(t.siteId, t.header, t.member),
  ],
);

export const siteDomain = pgTable(
  "site_domain",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    siteId: uuid("site_id")
      .notNull()
      .references(() => site.id, { onDelete: "cascade" }),
    /**
     * Lowercase ASCII host name (exact); the suffix without "*." (wildcard)
     * or "." (suffix); the pattern without "~" (regex).
     */
    name: text("name").notNull(),
    /** exact | wildcard | suffix | regex (contract DOMAIN_KINDS) */
    kind: text("kind").notNull().default("exact"),
    createdAt: createdAt(),
  },
  (t) => [
    // A domain (name and form) belongs to exactly one site.
    uniqueIndex("site_domain_name_uq").on(t.name, t.kind),
    uniqueIndex("site_domain_site_name_uq").on(t.siteId, t.name, t.kind),
    index("site_domain_site_idx").on(t.siteId),
  ],
);

export const siteDiagnostic = pgTable(
  "site_diagnostic",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    siteId: uuid("site_id")
      .notNull()
      .references(() => site.id, { onDelete: "cascade" }),
    domainId: uuid("domain_id")
      .notNull()
      .references(() => siteDomain.id, { onDelete: "cascade" }),
    host: text("host").notNull(),
    mode: text("mode").notNull(),
    state: text("state").notNull().default("running"),
    checks: jsonb("checks").$type<unknown[]>().notNull().default([]),
    plan: jsonb("plan").notNull(),
    createdAt: createdAt(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    index("site_diagnostic_created_idx").on(t.createdAt),
    index("site_diagnostic_expires_idx").on(t.expiresAt),
    index("site_diagnostic_site_idx").on(t.siteId, t.host),
  ],
);

export const originPool = pgTable(
  "origin_pool",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    siteId: uuid("site_id")
      .notNull()
      .references(() => site.id, { onDelete: "cascade" }),
    name: text("name").notNull().default("default"),
    /** weighted_random | round_robin | consistent_hash */
    policy: text("policy").notNull().default("weighted_random"),
    /** Verify certificates of HTTPS origins. */
    tlsVerify: boolean("tls_verify").notNull().default(true),
    /** system | origin_ca: trust anchors of the verification. */
    tlsTrust: text("tls_trust").notNull().default("system"),
    /** Present the cluster's origin client certificate to HTTPS origins (origin mutual TLS). */
    clientCertificate: boolean("client_certificate").notNull().default(false),
    /** Passive health check: consecutive failures that mark an origin down. */
    maxFails: integer("max_fails").notNull().default(3),
    /** Passive health check: seconds before a down origin is tried again. */
    recoverySeconds: integer("recovery_seconds").notNull().default(30),
    connectTimeoutMs: integer("connect_timeout_ms").notNull().default(10_000),
    sendTimeoutMs: integer("send_timeout_ms").notNull().default(60_000),
    readTimeoutMs: integer("read_timeout_ms").notNull().default(60_000),
    /** Reuse upstream connections (keep-alive pool). */
    keepalive: boolean("keepalive").notNull().default(true),
    keepaliveIdleSeconds: integer("keepalive_idle_seconds").notNull().default(60),
    keepaliveMaxRequests: integer("keepalive_max_requests").notNull().default(1000),
    /** http1 | http2: HTTP version of the requests to the origins. */
    protocol: text("protocol").notNull().default("http1"),
    /** Proxy gRPC requests over HTTP/2 end to end (protocol http2 only). */
    grpc: boolean("grpc").notNull().default(false),
    streamPolicies: jsonb("stream_policies").$type<unknown[]>().notNull().default([]),
    /** Active health check (contract `activeHealthCheck`), kept while off; `{}` means the defaults. */
    activeHealthCheck: jsonb("active_health_check")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    /** Session affinity (contract `sessionAffinity`), kept while off; `{}` means the defaults. */
    sessionAffinity: jsonb("session_affinity")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    /** Origins a request tries (1-5). */
    tries: integer("tries").notNull().default(3),
    /** Retry after 502, 503 and 504 responses of the origin. */
    statusRetry: boolean("status_retry").notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [index("origin_pool_site_idx").on(t.siteId)],
);

/**
 * Access keys of S3-compatible origins. The secret is envelope-encrypted with
 * the master key and only leaves the console over the mTLS node channel.
 */
export const originCredential = pgTable(
  "origin_credential",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    siteId: uuid("site_id")
      .notNull()
      .references(() => site.id, { onDelete: "cascade" }),
    accessKeyId: text("access_key_id").notNull(),
    /** JSON envelope of the secret access key. Never plaintext. */
    secretEnvelope: text("secret_envelope").notNull(),
    /** Bumped when the secret changes; part of the compiled configuration. */
    version: integer("version").notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("origin_credential_site_key_uq").on(t.siteId, t.accessKeyId)],
);

export const origin = pgTable(
  "origin",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    poolId: uuid("pool_id")
      .notNull()
      .references(() => originPool.id, { onDelete: "cascade" }),
    address: text("address").notNull(),
    port: integer("port").notNull(),
    /** http | https */
    scheme: text("scheme").notNull().default("http"),
    weight: integer("weight").notNull().default(1),
    backup: boolean("backup").notNull().default(false),
    hostHeader: text("host_header").notNull().default(""),
    sni: text("sni").notNull().default(""),
    /** Set for S3-compatible origins: requests are signed with this credential. */
    credentialId: uuid("credential_id").references(() => originCredential.id, {
      onDelete: "set null",
    }),
    obs: jsonb("obs").$type<{
      bucket: string;
      region: string;
      prefix: string;
      defaultObject: string;
      credentialVersion: number;
    }>(),
    obsSecretEnvelope: text("obs_secret_envelope"),
    s3Region: text("s3_region").notNull().default(""),
    /** Path-style bucket; empty for virtual-hosted endpoints. */
    s3Bucket: text("s3_bucket").notNull().default(""),
    /** Origin group inside the site (contract `group`); empty is the default group. */
    groupName: text("group_name").notNull().default(""),
    /** PROXY protocol version sent at the start of every connection (0 none, 1 or 2). */
    proxyProtocolVersion: integer("proxy_protocol_version").notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [index("origin_pool_idx").on(t.poolId)],
);

export const cacheRule = pgTable(
  "cache_rule",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    siteId: uuid("site_id")
      .notNull()
      .references(() => site.id, { onDelete: "cascade" }),
    priority: integer("priority").notNull().default(100),
    /**
     * The structured condition of rules saved before G5; empty since the
     * migration (the condition is `expression`).
     */
    pathPrefixes: text("path_prefixes").array().notNull().default(sql`'{}'::text[]`),
    extensions: text("extensions").array().notNull().default(sql`'{}'::text[]`),
    /** Exact URI paths. */
    paths: text("paths").array().notNull().default(sql`'{}'::text[]`),
    /** Response status codes; empty matches any cacheable status. */
    statusCodes: integer("status_codes").array().notNull().default(sql`'{}'::integer[]`),
    minSizeBytes: bigint("min_size_bytes", { mode: "number" }).notNull().default(0),
    maxSizeBytes: bigint("max_size_bytes", { mode: "number" }).notNull().default(0),
    /** The request condition (rule-engine expression, phase cache); "true" matches every request. */
    expression: text("expression").notNull().default(""),
    /** IP lists the expression references (`$name`), bound when it was saved. */
    listIds: uuid("list_ids").array().notNull().default(sql`'{}'::uuid[]`),
    /** cache | bypass */
    action: text("action").notNull().default("cache"),
    edgeTtlSeconds: integer("edge_ttl_seconds").notNull().default(3600),
    /** override | respect */
    originCacheControl: text("origin_cache_control").notNull().default("respect"),
    staleWhileRevalidateSeconds: integer("stale_while_revalidate_seconds").notNull().default(0),
    staleIfErrorSeconds: integer("stale_if_error_seconds").notNull().default(0),
    /** Cache responses to requests with an Authorization header (RFC 9111 section 3.5). */
    cacheAuthorized: boolean("cache_authorized").notNull().default(false),
    /** Cache-Control max-age towards clients; 0 keeps the origin's header. */
    browserTtlSeconds: integer("browser_ttl_seconds").notNull().default(0),
    /** Cache responses with Set-Cookie (only the fetched response carries the cookies). */
    cacheSetCookie: boolean("cache_set_cookie").notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [index("cache_rule_site_idx").on(t.siteId)],
);

/** Every published NodeConfig of a cluster. Revisions are immutable. */
export const configRevision = pgTable(
  "config_revision",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    clusterId: uuid("cluster_id")
      .notNull()
      .references(() => cluster.id, { onDelete: "cascade" }),
    revision: bigint("revision", { mode: "number" }).notNull(),
    contentHash: text("content_hash").notNull(),
    /** Binary NodeConfig protobuf. */
    ir: bytea("ir").notNull(),
    siteCount: integer("site_count").notNull().default(0),
    /** English rendering of the reason, kept for API readers; the UI localizes reason_code. */
    reason: text("reason").notNull().default(""),
    /** Stable reason code (e.g. "site_updated"); empty for revisions published before it existed. */
    reasonCode: text("reason_code").notNull().default(""),
    reasonParams: jsonb("reason_params")
      .$type<Record<string, string | number>>()
      .notNull()
      .default({}),
    createdByUserId: text("created_by_user_id").references(() => user.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("config_revision_cluster_revision_uq").on(t.clusterId, t.revision)],
);

/**
 * Configuration canary of a cluster: the policy (set on the clusters page) and
 * the current rollout. With the policy on, nodes in canary node groups get
 * `candidate_revision` while the others stay on `stable_revision`; without
 * it (or without a row) every node gets the latest revision.
 */
export const clusterRollout = pgTable("cluster_rollout", {
  clusterId: uuid("cluster_id")
    .primaryKey()
    .references(() => cluster.id, { onDelete: "cascade" }),
  enabled: boolean("enabled").notNull().default(false),
  windowSeconds: integer("window_seconds").notNull().default(300),
  autoPromote: boolean("auto_promote").notNull().default(true),
  /** Roll back when the canary 5xx ratio exceeds max(baseline × multiplier, floor)… */
  errorRatioMultiplier: real("error_ratio_multiplier").notNull().default(2),
  errorRatioFloor: real("error_ratio_floor").notNull().default(0.05),
  /** …and the canary nodes served at least this many requests in the window. */
  minRequests: integer("min_requests").notNull().default(100),
  /** idle | canary | awaiting_promotion | promoted | rolled_back | direct */
  state: text("state").notNull().default("idle"),
  /** Revision of the non-canary nodes; null means the latest revision. */
  stableRevision: bigint("stable_revision", { mode: "number" }),
  /** Revision of the canary nodes while a rollout runs. */
  candidateRevision: bigint("candidate_revision", { mode: "number" }),
  /** The candidate that was rolled back or promoted last. */
  lastCandidateRevision: bigint("last_candidate_revision", { mode: "number" }),
  windowStartedAt: timestamp("window_started_at", { withTimezone: true }),
  /** Canary nodes online when the window started; they decide the outcome. */
  canaryNodeIds: uuid("canary_node_ids").array().notNull().default(sql`'{}'::uuid[]`),
  /** Why the last rollout ended (auto_promote, manual_promote, apply_failed, ...). */
  outcome: text("outcome").notNull().default(""),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
  /** Last change of the policy columns; `updated_at` also moves with every rollout step. */
  policyUpdatedAt: timestamp("policy_updated_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: updatedAt(),
});

/** Latest apply receipt / heartbeat of each node. */
export const nodeConfigStatus = pgTable("node_config_status", {
  nodeId: uuid("node_id")
    .primaryKey()
    .references(() => node.id, { onDelete: "cascade" }),
  appliedRevision: bigint("applied_revision", { mode: "number" }).notNull().default(0),
  appliedContentHash: text("applied_content_hash").notNull().default(""),
  revisionReceiptVerified: boolean("revision_receipt_verified").notNull().default(false),
  /** applying | applied | failed */
  state: text("state").notNull().default("applying"),
  message: text("message").notNull().default(""),
  tierProbes: jsonb("tier_probes")
    .$type<{ id: string; host: string; port: number; upperNodeId: string; planVersion: string }[]>()
    .notNull()
    .default([]),
  dataPlaneHealthy: boolean("data_plane_healthy").notNull().default(false),
  appliedAt: timestamp("applied_at", { withTimezone: true }),
  reportedAt: timestamp("reported_at", { withTimezone: true }).defaultNow().notNull(),
  /** Certificates of the applied revision the node could not load, at most 100 (sorted by id). */
  certificateFailures: jsonb("certificate_failures")
    .$type<NodeCertificateFailure[]>()
    .notNull()
    .default([]),
});

/** Pre-aggregated per-minute traffic ("lite" analytics mode). */
export const nodeMinuteStats = pgTable(
  "node_minute_stats",
  {
    minute: timestamp("minute", { withTimezone: true }).notNull(),
    nodeId: uuid("node_id").notNull(),
    siteId: uuid("site_id")
      .notNull()
      .references(() => site.id, { onDelete: "cascade" }),
    requests: bigint("requests", { mode: "number" }).notNull().default(0),
    bytesSent: bigint("bytes_sent", { mode: "number" }).notNull().default(0),
    bytesReceived: bigint("bytes_received", { mode: "number" }).notNull().default(0),
    cacheHits: bigint("cache_hits", { mode: "number" }).notNull().default(0),
    cacheMisses: bigint("cache_misses", { mode: "number" }).notNull().default(0),
    topUrls: jsonb("top_urls").$type<Record<string, number>>().notNull().default({}),
    topIps: jsonb("top_ips").$type<Record<string, number>>().notNull().default({}),
    statusCodes: jsonb("status_codes").$type<Record<string, number>>().notNull().default({}),
    /** OWASP CRS rule id → matched requests (bounded, heaviest first). */
    wafRules: jsonb("waf_rules").$type<Record<string, number>>().notNull().default({}),
    /** Id of a rule with the log action → matched requests (bounded, heaviest first). */
    loggedRules: jsonb("logged_rules").$type<Record<string, number>>().notNull().default({}),
    extCounters: jsonb("ext_counters").$type<Record<string, number>>().notNull().default({}),
    /** Requests access authentication refused (access-auth-v1). */
    authFailures: bigint("auth_failures", { mode: "number" }).notNull().default(0),
    ...statsDimensionColumns(),
    /** Bytes WebP / AVIF variants saved against their originals (image-convert-v1). */
    imageBytesSaved: bigint("image_bytes_saved", { mode: "number" }).notNull().default(0),
    /** Responses served as Markdown converted from HTML (markdown-v1). */
    markdownResponses: bigint("markdown_responses", { mode: "number" }).notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.minute, t.nodeId, t.siteId] }),
    index("node_minute_stats_site_idx").on(t.siteId, t.minute),
  ],
);

/** Internal certificate authorities: node-channel, origin-client and origin-ca. Keys are envelope-encrypted. */
export const pkiAuthority = pgTable(
  "pki_authority",
  {
    /** The kind for the first generation, `<kind>-g<generation>` for later ones. */
    id: text("id").primaryKey(),
    /** node-channel | origin-client | origin-ca */
    kind: text("kind").notNull().default(""),
    /**
     * active: signs new certificates; next: an origin client CA origins are
     * told to trust before it becomes active; previous: the CA a rotation
     * replaced, still trusted until the operator retires it (then deleted).
     */
    status: text("status").notNull().default("active"),
    /** 1 for the first CA of its kind, one more for each rotation. */
    generation: integer("generation").notNull().default(1),
    certificatePem: text("certificate_pem").notNull(),
    fingerprintSha256: text("fingerprint_sha256").notNull(),
    /** JSON envelope produced by the server's master-key crypto. Never plaintext. */
    privateKeyEnvelope: text("private_key_envelope").notNull(),
    notAfter: timestamp("not_after", { withTimezone: true }).notNull(),
    /** An Origin CA's current CRL (PEM), rebuilt on every revocation; "" for the others. */
    crlPem: text("crl_pem").notNull().default(""),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("pki_authority_kind_status_idx").on(t.kind, t.status)],
);

export const auditLog = pgTable(
  "audit_log",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).defaultNow().notNull(),
    /** user | api_key | service_account | oauth_client | node | probe | system */
    actorType: text("actor_type").notNull(),
    actorId: text("actor_id").notNull().default(""),
    /** Display name of the actor at the time of the action. */
    actorName: text("actor_name").notNull().default(""),
    action: text("action").notNull(),
    targetType: text("target_type").notNull().default(""),
    targetId: text("target_id").notNull().default(""),
    /** Display name of the target at the time of the action (survives deletion). */
    targetName: text("target_name").notNull().default(""),
    ip: text("ip").notNull().default(""),
    userAgent: text("user_agent").notNull().default(""),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
  },
  (t) => [
    index("audit_log_occurred_idx").on(t.occurredAt),
    index("audit_log_action_idx").on(t.action, t.occurredAt),
  ],
);

/**
 * Platform-level machine identity for integrations. It cannot sign in: it
 * has no password, passkey or session, only keys that work on /api/v1 and
 * the scopes listed here.
 */
export const serviceAccount = pgTable("service_account", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull().unique(),
  scopes: text("scopes").array().notNull().default(sql`'{}'::text[]`),
  enabled: boolean("enabled").notNull().default(true),
  createdByUserId: text("created_by_user_id").references(() => user.id, { onDelete: "set null" }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

/** Only the current revision is live. Legacy keys have no row (revision zero). */
export const keyNetworkPolicy = pgTable(
  "key_network_policy",
  {
    kind: text("kind").$type<"access" | "service">().notNull(),
    keyId: text("key_id").notNull(),
    revision: integer("revision").notNull(),
    mode: text("mode").$type<"unrestricted" | "allow">().notNull(),
    cidrs: text("cidrs").array().notNull(),
    lastDeniedAt: timestamp("last_denied_at", { withTimezone: true }),
    lastUnknownAt: timestamp("last_unknown_at", { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.kind, t.keyId, t.revision] }),
    uniqueIndex("key_network_policy_current").on(t.kind, t.keyId),
  ],
);

/** Keys of a service account; only the SHA-256 of a key is stored, shown once at creation. */
export const serviceAccountKey = pgTable(
  "service_account_key",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    serviceAccountId: uuid("service_account_id")
      .notNull()
      .references(() => serviceAccount.id, { onDelete: "cascade" }),
    name: text("name").notNull().default(""),
    /** Hex SHA-256 of the full key. */
    keyHash: text("key_hash").notNull().unique(),
    /** First characters of the key, for recognizing it in lists. */
    prefix: text("prefix").notNull(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [index("service_account_key_account_idx").on(t.serviceAccountId)],
);

/**
 * Idempotency-Key records of /api/v1 writes, per caller: the request's
 * method, path and body hash, and the final response once it completed.
 * Kept 24 hours; 5xx responses are not kept.
 */
export const idempotencyKey = pgTable(
  "idempotency_key",
  {
    /** Credential identity and current scope, including its service account when applicable. */
    principal: text("principal").notNull(),
    key: text("key").notNull(),
    method: text("method").notNull(),
    path: text("path").notNull(),
    bodyHash: text("body_hash").notNull(),
    /** in_progress | completed */
    state: text("state").notNull().default("in_progress"),
    responseStatus: integer("response_status"),
    responseHeaders: jsonb("response_headers")
      .$type<Record<string, string>>()
      .notNull()
      .default({}),
    /** Base64 of the response body. */
    responseBody: text("response_body").notNull().default(""),
    /** An in-progress record older than this was abandoned (crash) and may be taken over. */
    lockedUntil: timestamp("locked_until", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.principal, t.key] }),
    index("idempotency_key_expires_idx").on(t.expiresAt),
  ],
);

/**
 * Node certificates revoked when a node is deleted. The node channel refuses
 * any client certificate whose serial is listed here.
 */
export const nodeCertificateRevocation = pgTable("node_certificate_revocation", {
  serial: text("serial").primaryKey(),
  /** Not a foreign key: the node row is gone by the time the entry matters. */
  nodeId: uuid("node_id").notNull(),
  fingerprintSha256: text("fingerprint_sha256").notNull().default(""),
  reason: text("reason").notNull().default(""),
  revokedAt: timestamp("revoked_at", { withTimezone: true }).defaultNow().notNull(),
});

/** Platform-wide key/value settings (setup token state, later SMTP, GeoIP ...). */
export const systemSetting = pgTable("system_setting", {
  key: text("key").primaryKey(),
  value: jsonb("value").$type<Record<string, unknown>>().notNull().default({}),
  updatedAt: updatedAt(),
});

/**
 * Latest health state each node reported for origins it saw failing, one row
 * per check (passive: real traffic, active: the agent's probes).
 */
export const originHealth = pgTable(
  "origin_health",
  {
    nodeId: uuid("node_id")
      .notNull()
      .references(() => node.id, { onDelete: "cascade" }),
    originId: uuid("origin_id")
      .notNull()
      .references(() => origin.id, { onDelete: "cascade" }),
    siteId: uuid("site_id")
      .notNull()
      .references(() => site.id, { onDelete: "cascade" }),
    healthy: boolean("healthy").notNull(),
    consecutiveFailures: integer("consecutive_failures").notNull().default(0),
    /** Text of the last failure as the node wrote it (fallback for unknown codes). */
    lastError: text("last_error").notNull().default(""),
    /** Stable code of the last failure (e.g. "timeout"); empty for older nodes. */
    lastErrorCode: text("last_error_code").notNull().default(""),
    lastErrorParams: jsonb("last_error_params")
      .$type<Record<string, string>>()
      .notNull()
      .default({}),
    lastFailureAt: timestamp("last_failure_at", { withTimezone: true }),
    downUntil: timestamp("down_until", { withTimezone: true }),
    reportedAt: timestamp("reported_at", { withTimezone: true }).defaultNow().notNull(),
    /** passive | active */
    source: text("source").notNull().default("passive"),
  },
  (t) => [
    primaryKey({ columns: [t.nodeId, t.originId, t.source] }),
    index("origin_health_site_idx").on(t.siteId),
  ],
);

/**
 * A cache purge or prefetch requested in the console. It is delivered to
 * every node of the affected clusters as a typed node task.
 */
export const cacheTask = pgTable(
  "cache_task",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** url | prefix | site | prefetch | host | tag | sitemap */
    type: text("type").notNull(),
    /** What the user asked for: URLs, prefixes, site names, hosts, tags or the sitemap URL. */
    targets: text("targets").array().notNull().default(sql`'{}'::text[]`),
    siteIds: uuid("site_ids").array().notNull().default(sql`'{}'::uuid[]`),
    /**
     * Resolved node payload: [{ siteId, clusterId, type, host, path, query,
     * url }], plus tag (tag), variants (prefetch, sitemap) and maxUrls (sitemap).
     */
    payload: jsonb("payload").$type<Record<string, string>[]>().notNull().default([]),
    createdByUserId: text("created_by_user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    createdByName: text("created_by_name").notNull().default(""),
    /**
     * user | recovery (a whole-site purge for purges a node missed) |
     * purge_method (a PURGE request a node accepted; createdByName is the node)
     */
    source: text("source").notNull().default("user"),
    createdAt: createdAt(),
    /** Set once every node reported a result (or the task expired). */
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [index("cache_task_created_idx").on(t.createdAt)],
);

/** Delivery and result of a cache task on one node. */
export const cacheTaskNode = pgTable(
  "cache_task_node",
  {
    taskId: uuid("task_id")
      .notNull()
      .references(() => cacheTask.id, { onDelete: "cascade" }),
    nodeId: uuid("node_id")
      .notNull()
      .references(() => node.id, { onDelete: "cascade" }),
    clusterId: uuid("cluster_id").notNull(),
    /** Node name when the task was created (survives renames in the list). */
    nodeName: text("node_name").notNull().default(""),
    /** pending | running | succeeded | failed | skipped (node disabled) */
    state: text("state").notNull().default("pending"),
    /** Text of the outcome (from the node, or the console's English fallback). */
    message: text("message").notNull().default(""),
    /** Stable code of a failed or skipped outcome (e.g. "prefetch_failed", "task_expired"). */
    errorCode: text("error_code").notNull().default(""),
    errorParams: jsonb("error_params").$type<Record<string, string>>().notNull().default({}),
    succeeded: integer("succeeded").notNull().default(0),
    failed: integer("failed").notNull().default(0),
    dispatchedAt: timestamp("dispatched_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    /** When a missed purge (expired or skipped) was made up with a whole-site purge. */
    recoveredAt: timestamp("recovered_at", { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.taskId, t.nodeId] }),
    index("cache_task_node_node_idx").on(t.nodeId, t.state),
    // Purges a node missed and has yet to make up (missedPurges, every pull).
    index("cache_task_node_missed_idx")
      .on(t.nodeId)
      .where(sql`${t.recoveredAt} is null and ${t.state} in ('failed', 'skipped')`),
  ],
);

/**
 * Round trip times from nodes to the tiered cache's latency targets (an
 * origin address and port, `target_id` its hash; ReportStatusRequest
 * .tier_latencies, ADR-0073): the latest measurement per node and target.
 */
export const tierLatency = pgTable(
  "tier_latency",
  {
    nodeId: uuid("node_id")
      .notNull()
      .references(() => node.id, { onDelete: "cascade" }),
    targetId: text("target_id").notNull(),
    samples: jsonb("samples").$type<{ at: number; rttMs: number }[]>(),
    family: integer("family"),
    /** 0 when no attempt connected. */
    rttMs: integer("rtt_ms").notNull(),
    ok: boolean("ok").notNull(),
    measuredAt: timestamp("measured_at", { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.nodeId, t.targetId] })],
);

/** One node's upper tiers in a site's tiered cache plan, and why (ADR-0073). */
export interface TierHopData {
  nodeId: string;
  uppers: { nodeId: string; reason: string; rttMs: number | null }[];
}

/**
 * The tiered cache's current choice of upper tiers per site: compiled into
 * NodeConfig.tiered_cache. Kept until a better choice clears the hysteresis
 * (services/tiered-cache), so plans do not flap with every measurement.
 */
export const tierSelection = pgTable("tier_selection", {
  siteId: uuid("site_id")
    .primaryKey()
    .references(() => site.id, { onDelete: "cascade" }),
  /** off | smart | generic | regional | custom, as effective when chosen. */
  topology: text("topology").notNull(),
  pathState: jsonb("path_state").$type<Record<string, unknown>>(),
  hops: jsonb("hops").$type<TierHopData[]>().notNull().default([]),
  /** The latency target the choice is for; "" for topologies without one. */
  targetId: text("target_id").notNull().default(""),
  chosenAt: timestamp("chosen_at", { withTimezone: true }).notNull().defaultNow(),
});
