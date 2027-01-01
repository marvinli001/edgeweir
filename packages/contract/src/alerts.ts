import { oc } from "@orpc/contract";
import * as z from "zod";
import { parseUrl } from "./addresses";
import { isoDateTime, uuid } from "./schemas";
export const alertKind = z.enum([
  "node_offline",
  "certificate_expiring",
  "origin_unavailable",
  "high_5xx",
  "cc_mitigation",
  /**
   * Usage protection (usage-guard.ts): the period's usage of a metric (the
   * resource) reached the warning threshold / 100%. Held until the period
   * ends or the usage is no longer over: at most once per period and level.
   */
  "usage_warning",
  "usage_limit",
  /**
   * A node's clock is off from the console's by clockSkewSeconds or more
   * (one alert per node, like node_offline; nodes since v1.5.0 report it).
   */
  "node_clock_skew",
]);
/** Platform alerts (clusters, DNS): platform channels only, no subscriptions. */
const platformAlertKind = z.enum([
  "config_rollout_failed",
  "config_rollout_no_canary",
  "config_rule_invalid",
  "dns_mass_removal_blocked",
  /** A scheduling rule acts on a node (resolved when the action recovers). */
  "scheduling_action",
  /**
   * Nodes report a certificate they could not load (certificate-isolation-v1;
   * resolved when no node reports it).
   */
  "certificate_unloadable",
  /**
   * DNS reconciliation of a cluster has failed for 5 minutes without a
   * success (resolved by the next success, or when nothing is written any
   * more).
   */
  "dns_reconcile_failed",
  /**
   * An enabled external probe source with mappings has had no successful
   * poll or delivery for its staleAfterSeconds (its results stopped
   * counting; resolved by the next success, or when disabled or deleted).
   */
  "probe_source_stale",
]);
export const alertEventKind = z.enum([...alertKind.options, ...platformAlertKind.options]);
const endpoint = z
  .url()
  .max(4096)
  .refine((s) => {
    const u = parseUrl(s);
    return !!u && ["http:", "https:"].includes(u.protocol) && !u.username && !u.password && !u.hash;
  });
function providerWebhook(matches: (url: URL) => boolean) {
  return endpoint.refine((value) => {
    const url = parseUrl(value);
    return url?.protocol === "https:" && !url.port && matches(url);
  });
}
const xCredential = z
  .string()
  .min(1)
  .max(4096)
  .regex(/^[!-~]+$/);
const smsCredential = z.string().regex(/^[A-Za-z0-9]{1,128}$/);
const smsSecret = z.string().min(1).max(256);
const smsSignName = z.string().trim().min(1).max(64);
/**
 * SMS channels: recipients (E.164, or mainland numbers without +86) and the
 * sends a channel makes at most per sliding hour and day (tests included).
 */
const smsFields = {
  phoneNumbers: z
    .array(z.string().regex(/^\+?\d{5,15}$/))
    .min(1)
    .max(20),
  hourlyLimit: z.number().int().min(1).max(100).default(10),
  dailyLimit: z.number().int().min(1).max(1000).default(50),
};
export const alertChannelConfig = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("webhook"), url: endpoint, bearer: z.string().max(4096).optional() }),
  z.object({ kind: z.literal("email"), to: z.array(z.email()).min(1).max(20) }),
  z.object({
    kind: z.literal("slack"),
    url: providerWebhook(
      (url) =>
        ["hooks.slack.com", "hooks.slack-gov.com"].includes(url.hostname) &&
        /^\/services\/[^/]+\/[^/]+\/[^/]+$/.test(url.pathname),
    ),
  }),
  z.object({
    kind: z.literal("discord"),
    url: providerWebhook(
      (url) =>
        ["discord.com", "discordapp.com", "canary.discord.com", "ptb.discord.com"].includes(
          url.hostname,
        ) && /^\/api\/(?:v\d+\/)?webhooks\/\d+\/[\w.-]+$/.test(url.pathname),
    ),
  }),
  z.object({
    kind: z.literal("teams"),
    url: providerWebhook(
      (url) =>
        (url.hostname.endsWith(".api.powerplatform.com") ||
          url.hostname.endsWith(".logic.azure.com")) &&
        /\/workflows\/[^/]+\/triggers\/[^/]+\/paths\/invoke$/.test(url.pathname) &&
        !!url.searchParams.get("sig"),
    ),
  }),
  z
    .object({
      kind: z.literal("x"),
      recipientId: z.string().regex(/^\d{1,19}$/),
      accessToken: xCredential,
      refreshToken: xCredential.optional(),
      clientId: xCredential.optional(),
      clientSecret: xCredential.optional(),
    })
    .refine((c) => (c.clientId ? !!c.refreshToken : !c.refreshToken && !c.clientSecret)),
  z.object({
    kind: z.literal("dingtalk"),
    url: endpoint.refine((s) => parseUrl(s)?.hostname === "oapi.dingtalk.com"),
    secret: z.string().max(4096).optional(),
  }),
  z.object({
    kind: z.literal("wecom"),
    url: endpoint.refine((s) => parseUrl(s)?.hostname === "qyapi.weixin.qq.com"),
  }),
  z.object({
    kind: z.literal("telegram"),
    token: z.string().regex(/^\d+:[A-Za-z0-9_-]{20,200}$/),
    chatId: z.string().regex(/^-?\d{1,24}$|^@[A-Za-z][A-Za-z0-9_]{4,31}$/),
  }),
  z.object({
    kind: z.literal("aliyun_sms"),
    accessKeyId: smsCredential,
    accessKeySecret: smsSecret,
    signName: smsSignName,
    templateCode: z.string().regex(/^[A-Za-z0-9_]{1,64}$/),
    ...smsFields,
    maxParamLength: z.number().int().min(1).max(100).default(35),
  }),
  z.object({
    kind: z.literal("tencent_sms"),
    secretId: smsCredential,
    secretKey: smsSecret,
    sdkAppId: z.string().regex(/^\d{1,20}$/),
    region: z.enum(["ap-guangzhou", "ap-beijing", "ap-nanjing"]).default("ap-guangzhou"),
    signName: smsSignName,
    templateId: z.string().regex(/^\d{1,20}$/),
    ...smsFields,
    // Accounts opened since 2024-01-25 accept 6 characters per variable by default.
    maxParamLength: z.number().int().min(1).max(100).default(6),
  }),
]);
export const alertChannelInput = z.object({
  name: z.string().trim().min(1).max(100),
  enabled: z.boolean().default(true),
  platform: z.boolean().default(false),
  locale: z.enum(["zh-CN", "en"]).default("zh-CN"),
  config: alertChannelConfig,
});
const channel = z.object({
  id: uuid,
  name: z.string(),
  kind: z.string(),
  enabled: z.boolean(),
  platform: z.boolean(),
  locale: z.enum(["zh-CN", "en"]),
  lastError: z.string(),
});
export const alertPolicy = z.object({
  nodeOfflineSeconds: z.number().int().min(45).max(3600).default(90),
  certificateHours: z.number().int().min(1).max(720).default(72),
  errorRatio: z.number().min(0.01).max(1).default(0.2),
  minimumRequests: z.number().int().min(1).max(1000000).default(100),
  windowMinutes: z.number().int().min(1).max(60).default(5),
  clockSkewSeconds: z.number().int().min(5).max(3600).default(30),
});
export const smtpInput = z.object({
  host: z.string().trim().min(1).max(253),
  port: z.number().int().min(1).max(65535).default(465),
  secure: z.boolean().default(true),
  from: z.email(),
  username: z.string().min(1).max(320),
  password: z.string().min(1).max(4096).optional(),
  /** PEM certificates that replace the system trust store for this server's TLS. */
  ca: z.string().trim().max(65536).default(""),
});
/** Sites a subscription lists at most. */
const MAX_SUBSCRIPTION_SITES = 1000;
const subscription = z.object({
  id: uuid,
  channelId: uuid,
  channelName: z.string(),
  kinds: z.array(alertKind),
  enabled: z.boolean(),
  /** Every site, present and future; `sites` is then empty. */
  allSites: z.boolean(),
  /** The sites covered, by name; a deleted site drops out. */
  sites: z.array(z.object({ id: uuid, name: z.string() })),
});
const subscriptionFields = {
  kinds: z.array(alertKind).min(1).max(alertKind.options.length),
  /** Every site, present and future; siteIds must then be empty. */
  allSites: z.boolean().default(false),
  /** The sites covered when allSites is false: at least one. */
  siteIds: z.array(uuid).max(MAX_SUBSCRIPTION_SITES).default([]),
  enabled: z.boolean().default(true),
};
/** All sites, or a set of them: exactly one. */
const coversSites = (input: { allSites: boolean; siteIds: string[] }) =>
  input.allSites !== input.siteIds.length > 0;
const coversSitesIssue = { message: "set allSites or list siteIds, not both", path: ["siteIds"] };
const alertSubscriptionInput = z
  .object({ channelId: uuid, ...subscriptionFields })
  .refine(coversSites, coversSitesIssue);
export const alertsContract = {
  channels: oc
    .route({ method: "GET", path: "/alerts/channels", tags: ["alerts"] })
    .output(z.array(channel)),
  createChannel: oc
    .route({ method: "POST", path: "/alerts/channels", tags: ["alerts"] })
    .input(alertChannelInput)
    .output(channel),
  updateChannel: oc
    .route({ method: "PUT", path: "/alerts/channels/{id}", tags: ["alerts"] })
    .input(
      z.object({
        id: uuid,
        name: z.string().trim().min(1).max(100).optional(),
        enabled: z.boolean().optional(),
        platform: z.boolean().optional(),
        locale: z.enum(["zh-CN", "en"]).optional(),
        config: alertChannelConfig.optional(),
      }),
    )
    .output(channel),
  deleteChannel: oc
    .route({ method: "DELETE", path: "/alerts/channels/{id}", tags: ["alerts"] })
    .input(z.object({ id: uuid }))
    .output(z.object({ ok: z.literal(true) })),
  testChannel: oc
    .route({ method: "POST", path: "/alerts/channels/{id}/test", tags: ["alerts"] })
    .input(z.object({ id: uuid }))
    .output(z.object({ ok: z.literal(true) })),
  policy: oc.route({ method: "GET", path: "/alerts/policy", tags: ["alerts"] }).output(alertPolicy),
  setPolicy: oc
    .route({ method: "PUT", path: "/alerts/policy", tags: ["alerts"] })
    .input(alertPolicy)
    .output(alertPolicy),
  smtp: oc.route({ method: "GET", path: "/alerts/smtp", tags: ["alerts"] }).output(
    smtpInput
      .omit({ password: true })
      .extend({ caFile: z.boolean().describe("EDGEWEIR_SMTP_CA_FILE is set") })
      .nullable(),
  ),
  setSmtp: oc
    .route({ method: "PUT", path: "/alerts/smtp", tags: ["alerts"] })
    .input(smtpInput)
    .output(z.object({ ok: z.literal(true) })),
  subscriptions: oc
    .route({ method: "GET", path: "/alerts/subscriptions", tags: ["alerts"] })
    .output(z.array(subscription)),
  /** Creates the subscription of a channel, or replaces the one it has. */
  subscribe: oc
    .route({ method: "POST", path: "/alerts/subscriptions", tags: ["alerts"] })
    .input(alertSubscriptionInput)
    .output(subscription),
  updateSubscription: oc
    .route({ method: "PUT", path: "/alerts/subscriptions/{id}", tags: ["alerts"] })
    .input(z.object({ id: uuid, ...subscriptionFields }).refine(coversSites, coversSitesIssue))
    .output(subscription),
  unsubscribe: oc
    .route({ method: "DELETE", path: "/alerts/subscriptions/{id}", tags: ["alerts"] })
    .input(z.object({ id: uuid }))
    .output(z.object({ ok: z.literal(true) })),
  active: oc
    .route({ method: "GET", path: "/alerts/active", tags: ["alerts"] })
    .input(z.object({ siteId: uuid.optional() }).optional())
    .output(
      z.array(
        z.object({
          key: z.string(),
          kind: alertEventKind,
          objectName: z.string(),
          resourceId: z.string(),
          startedAt: isoDateTime,
        }),
      ),
    ),
  events: oc
    .route({ method: "GET", path: "/alerts/events", tags: ["alerts"] })
    .input(z.object({ siteId: uuid.optional() }))
    .output(
      z.array(
        z.object({
          id: uuid,
          /** Null for platform alerts (clusters, DNS). */
          siteId: uuid.nullable(),
          kind: alertEventKind,
          status: z.enum(["firing", "resolved"]),
          occurredAt: z.string(),
          /** The site, or the cluster / "DNS" of a platform alert. */
          siteName: z.string(),
        }),
      ),
    ),
};
export type AlertKind = z.infer<typeof alertKind>;
export type PlatformAlertKind = z.infer<typeof platformAlertKind>;
export type AlertEventKind = z.infer<typeof alertEventKind>;
export type AlertPolicy = z.infer<typeof alertPolicy>;
export type AlertChannelInput = z.infer<typeof alertChannelInput>;
export type AlertChannelConfig = z.infer<typeof alertChannelConfig>;
export type SmtpInput = z.infer<typeof smtpInput>;
