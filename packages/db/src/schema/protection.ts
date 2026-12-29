import { sql } from "drizzle-orm";
import {
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { cluster, node, site } from "./core";

/**
 * A site's CC policy as saved (contract `siteCcPolicy`). With `followTemplate`
 * the thresholds come from the platform template (system setting
 * `cc_template`); the saved values are kept for switching back.
 */
export interface StoredCcPolicy {
  enabled: boolean;
  followTemplate: boolean;
  maxLevel: string;
  highPowInsteadOfCaptcha: boolean;
  windowSeconds: number;
  siteQps: number;
  urlQps: number;
  ipQps: number;
  ipBanSeconds: number;
  originErrorPercent: number;
  originErrorMinRequests: number;
  escalateAfterSeconds: number;
  cooldownSeconds: number;
}

/** A CRS exclusion as saved (contract `wafExclusion`). */
export interface StoredWafExclusion {
  path: string;
  exact: boolean;
  ruleIds: number[];
  targets: string[];
}

/** Title and hint of a site's challenge pages (contract `challengeText`). */
export interface StoredChallengeText {
  titleZh: string;
  hintZh: string;
  titleEn: string;
  hintEn: string;
}

/** OWASP CRS managed rules of a site; no row means off with the defaults. */
export const siteWaf = pgTable("site_waf", {
  siteId: uuid("site_id")
    .primaryKey()
    .references(() => site.id, { onDelete: "cascade" }),
  /** off | detect | block */
  mode: text("mode").notNull().default("off"),
  /** 1 to 4. */
  paranoiaLevel: integer("paranoia_level").notNull().default(1),
  /** Inbound anomaly score threshold, 1 to 1000. */
  anomalyThreshold: integer("anomaly_threshold").notNull().default(5),
  /**
   * Exclusions in the site's order (contract `wafExclusion`): rule ids that do not run, or do
   * not inspect the targets, for a path or the whole site (path "").
   */
  exclusions: jsonb("exclusions").$type<StoredWafExclusion[]>().notNull().default([]),
  categoryPolicy: jsonb("category_policy"),
  /** Request body bytes inspected, 0 to 134217728. */
  requestBodyLimit: integer("request_body_limit").notNull().default(131_072),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
});

/** Challenges and CC mitigation of a site; no row means the defaults (everything off). */
export const siteProtection = pgTable("site_protection", {
  siteId: uuid("site_id")
    .primaryKey()
    .references(() => site.id, { onDelete: "cascade" }),
  /** Challenge every GET/HEAD request without a valid pass. */
  underAttack: boolean("under_attack").notNull().default(false),
  /** cookie302 | js | pow | captcha */
  underAttackChallenge: text("under_attack_challenge").notNull().default("js"),
  /** Lifetime of a pass, 300 to 86400 seconds. */
  passTtlSeconds: integer("pass_ttl_seconds").notNull().default(1800),
  /** Leading zero bits of the proof of work (8 to 24). */
  powDifficulty: integer("pow_difficulty").notNull().default(16),
  /** Proof of work that replaces the image captcha (8 to 26, at least pow_difficulty). */
  powHighDifficulty: integer("pow_high_difficulty").notNull().default(20),
  /** Null until the CC policy is first saved (then it is off). */
  cc: jsonb("cc").$type<StoredCcPolicy>(),
  /** Record the JA4 fingerprint in sampled access logs. */
  logJa4: boolean("log_ja4").notNull().default(false),
  /** Skip Under Attack and CC challenges for verified search engine crawlers (challenge-v2). */
  allowVerifiedBots: boolean("allow_verified_bots").notNull().default(false),
  /** Title and hint of the challenge pages; empty values keep the built-in text. */
  challengeText: jsonb("challenge_text")
    .$type<Partial<StoredChallengeText>>()
    .notNull()
    .default({}),
  /** Ban an address after failureThreshold challenge failures within 10 minutes. */
  failureBanEnabled: boolean("failure_ban_enabled").notNull().default(false),
  failureThreshold: integer("failure_threshold").notNull().default(10),
  failureBanSeconds: integer("failure_ban_seconds").notNull().default(600),
  /** Widget of the interactive challenge: global | builtin | site (the site's challenge_provider row). */
  interactiveProvider: text("interactive_provider").notNull().default("global"),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
});

/**
 * Interactive challenge providers: one row per site that has its
 * own and one global default (site_id null). The secret fields of the kind (contract
 * CHALLENGE_PROVIDER_SECRETS) are a JSON document envelope-encrypted with purpose
 * "challenge_provider.secret_envelope" bound to the row id; nodes of clusters whose sites use the row
 * fetch it as an origin credential (GetOriginCredentials, version secret_version).
 */
export const challengeProvider = pgTable(
  "challenge_provider",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Null: the global default. */
    siteId: uuid("site_id").references(() => site.id, { onDelete: "cascade" }),
    /** builtin | turnstile | recaptcha_v2 | recaptcha_v3 | recaptcha_enterprise | tencent | aliyun | geetest */
    kind: text("kind").notNull(),
    builtinKind: text("builtin_kind").notNull().default("image"),
    alternative: text("alternative").notNull().default("pow_high"),
    /** Public key: site key, CaptchaAppId, SceneId or captcha_id. */
    siteKey: text("site_key").notNull().default(""),
    /** reCAPTCHA v3 / Enterprise lowest passing score in hundredths. */
    minScore: integer("min_score").notNull().default(50),
    projectId: text("project_id").notNull().default(""),
    /** Alibaba Cloud: cn | sgp, and the identity prefix. */
    region: text("region").notNull().default("cn"),
    prefix: text("prefix").notNull().default(""),
    /** JSON envelope of the secret fields; null for builtin. Never plaintext. */
    secretEnvelope: text("secret_envelope"),
    /** Raised whenever the secret or the kind changes, so nodes fetch it again. */
    secretVersion: integer("secret_version").notNull().default(1),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [unique("challenge_provider_site_uq").on(t.siteId).nullsNotDistinct()],
);

/**
 * A site's automatic mitigation (ADR-0051): when a node's CC level for the
 * site reaches `threshold`, Under Attack is turned on and held until the
 * escalation has been over for `duration_minutes`. No row means off. The
 * columns from `active_since` are the state the worker keeps; the
 * mitigation only lifts the Under Attack it turned on itself.
 */
export const siteAutoMitigation = pgTable("site_auto_mitigation", {
  siteId: uuid("site_id")
    .primaryKey()
    .references(() => site.id, { onDelete: "cascade" }),
  enabled: boolean("enabled").notNull().default(true),
  /** cookie302 | js | pow | captcha: the CC level that starts it. */
  threshold: text("threshold").notNull(),
  /** Minutes Under Attack stays on after the level was last at the threshold, 5 to 1440. */
  durationMinutes: integer("duration_minutes").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  /** Set while the mitigation holds Under Attack: since when, until when, at which level. */
  activeSince: timestamp("active_since", { withTimezone: true }),
  expiresAt: timestamp("expires_at", { withTimezone: true }),
  triggerLevel: text("trigger_level"),
  /** The operator took over: no new mitigation until the level is below the threshold again. */
  paused: boolean("paused").notNull().default(false),
  /** Error code of the last change that could not be published; empty when none. */
  lastError: text("last_error").notNull().default(""),
  evaluatedAt: timestamp("evaluated_at", { withTimezone: true }),
});

/**
 * HMAC keys of challenge passes, three per cluster once a cluster uses
 * challenges: next, current and previous. Nodes sign with current and accept
 * all three; the daily rotation shifts the roles and creates a new next. The
 * secret (32 random bytes) is envelope-encrypted with purpose
 * "challenge_key.secret" bound to the row id; it is generated when a node
 * first fetches the key (GetChallengeKeys), so null means not generated yet.
 */
export const challengeKey = pgTable(
  "challenge_key",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    clusterId: uuid("cluster_id")
      .notNull()
      .references(() => cluster.id, { onDelete: "cascade" }),
    /** next | current | previous */
    role: text("role").notNull(),
    /** JSON envelope of the secret. Never plaintext. */
    secret: text("secret"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex("challenge_key_cluster_role_uq").on(t.clusterId, t.role)],
);

/**
 * TLS session ticket keys of a cluster: next, current and previous. Nodes
 * encrypt tickets with current and decrypt with all three; the rotation
 * every 12 hours shifts the roles and creates a new next. The secret (80
 * random bytes: key name, AES-256 key, HMAC-SHA256 key, the format of
 * nginx's ssl_session_ticket_key) is envelope-encrypted with purpose
 * "session_ticket_key.secret" bound to the row id; it is generated when a
 * node first fetches the key (GetSessionTicketKeys) and never travels in a
 * configuration.
 */
export const sessionTicketKey = pgTable(
  "session_ticket_key",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    clusterId: uuid("cluster_id")
      .notNull()
      .references(() => cluster.id, { onDelete: "cascade" }),
    /** next | current | previous */
    role: text("role").notNull(),
    /** JSON envelope of the secret, null until a node first fetches the key. Never plaintext. */
    secret: text("secret"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex("session_ticket_key_cluster_role_uq").on(t.clusterId, t.role)],
);

/** One of the heaviest addresses or paths of a CC window (approximate). */
export interface TopCount {
  value: string;
  count: number;
}

/**
 * CC mitigation decisions reported by nodes (ReportSecurityEvents): site and
 * path level changes and automatic bans. Deleted after the retention period
 * of the system setting `protection_settings`.
 */
export const securityEvent = pgTable(
  "security_event",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    nodeId: uuid("node_id").references(() => node.id, { onDelete: "set null" }),
    /** The node's own event id; retries carry the same one. */
    nodeEventId: text("node_event_id").notNull(),
    siteId: uuid("site_id")
      .notNull()
      .references(() => site.id, { onDelete: "cascade" }),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }).defaultNow().notNull(),
    /** site_level | path_level | ip_banned */
    kind: text("kind").notNull(),
    /** normal | cookie302 | js | pow | captcha (after and before the change) */
    level: text("level").notNull().default(""),
    previousLevel: text("previous_level").notNull().default(""),
    path: text("path").notNull().default(""),
    address: text("address").notNull().default(""),
    /** site_qps | url_qps | ip_qps | origin_error_rate | cooldown */
    metric: text("metric").notNull().default(""),
    observed: doublePrecision("observed").notNull().default(0),
    threshold: doublePrecision("threshold").notNull().default(0),
    topIps: jsonb("top_ips").$type<TopCount[]>().notNull().default([]),
    topPaths: jsonb("top_paths").$type<TopCount[]>().notNull().default([]),
  },
  (t) => [
    uniqueIndex("security_event_node_event_uq").on(t.nodeId, t.nodeEventId),
    index("security_event_site_time_idx").on(t.siteId, t.occurredAt),
    index("security_event_time_idx").on(t.occurredAt),
    // Raises reported moments ago (elevatedSites, every minute): a node may
    // report an event long after it occurred.
    index("security_event_raise_idx")
      .on(t.receivedAt)
      .where(sql`${t.kind} = 'site_level' and ${t.level} <> 'normal'`),
  ],
);

/**
 * A site's AI crawl control (ADR-0070, contract `aiCrawlSiteSettings`): its
 * crawler and operator actions, the overrides of the global impersonator,
 * challenge and block response settings (null follows them), the managed
 * robots.txt and pay per crawl. No row means the defaults.
 */
export const siteAiCrawl = pgTable("site_ai_crawl", {
  siteId: uuid("site_id")
    .primaryKey()
    .references(() => site.id, { onDelete: "cascade" }),
  /** crawler id → allow | block | challenge | charge */
  crawlers: jsonb("crawlers").$type<Record<string, string>>().notNull().default({}),
  /** operator id → allow | block | challenge | charge */
  operators: jsonb("operators").$type<Record<string, string>>().notNull().default({}),
  impersonators: text("impersonators"),
  challenge: text("challenge"),
  blockStatus: integer("block_status"),
  blockBody: text("block_body"),
  robotsManaged: boolean("robots_managed").notNull().default(false),
  /** Content signals: unset | yes | no. */
  signalSearch: text("signal_search").notNull().default("unset"),
  signalAiInput: text("signal_ai_input").notNull().default("unset"),
  signalAiTrain: text("signal_ai_train").notNull().default("unset"),
  payPerCrawl: boolean("pay_per_crawl").notNull().default(false),
  /** Millionths of a US dollar. */
  priceMicros: integer("price_micros").notNull().default(10000),
  dynamicPricing: boolean("dynamic_pricing").notNull().default(false),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});
