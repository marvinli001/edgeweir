import { challengeKinds, challengeTypes } from "@edgeweir/rule-engine";
import { oc } from "@orpc/contract";
import * as z from "zod";
import { isoDateTime, uuid } from "./schemas";

/**
 * Challenges, Under Attack and tiered CC mitigation. Challenge types are also
 * levels, in rising strength: cookie302 (1), js (2), pow (3), captcha (4). A
 * pass of one level satisfies every requirement up to it.
 */
export const CHALLENGE_TYPES = challengeTypes;
const challengeType = z.enum(challengeTypes);
/**
 * What Under Attack and challenge rules can ask for (challenge-v3): the types and `managed`,
 * which asks for the pow level and turns interactive (captcha) only for suspicious clients.
 */
const challengeKind = z.enum(challengeKinds);

/**
 * Widgets of the interactive challenge (the captcha level). The builtin modes run locally.
 * Other providers are verified by the node agent. When a provider
 * cannot be reached the node serves the built-in image instead (challenge-v3).
 */
export const CHALLENGE_PROVIDER_KINDS = [
  "builtin",
  "turnstile",
  "recaptcha_v2",
  "recaptcha_v3",
  "recaptcha_enterprise",
  "tencent",
  "aliyun",
  "geetest",
] as const;
const challengeProviderKind = z.enum(CHALLENGE_PROVIDER_KINDS);
/** Secret fields of each provider; written only, never read back. */
export const CHALLENGE_PROVIDER_SECRETS = {
  builtin: [],
  turnstile: ["secret"],
  recaptcha_v2: ["secret"],
  recaptcha_v3: ["secret"],
  recaptcha_enterprise: ["apiKey"],
  tencent: ["secretId", "secretKey", "appSecretKey"],
  aliyun: ["accessKeyId", "accessKeySecret"],
  geetest: ["captchaKey"],
} as const satisfies Record<ChallengeProviderKind, readonly string[]>;
/** Lowest reCAPTCHA v3 / Enterprise score that passes, in hundredths. */
export const MIN_SCORE_RANGE = { min: 1, max: 100 } as const;
export const MIN_SCORE_DEFAULT = 50;
/** Alibaba Cloud regions of the captcha service (cn: cn-shanghai, sgp: ap-southeast-1). */
export const ALIYUN_REGIONS = ["cn", "sgp"] as const;

/** A provider's public key: site key, CaptchaAppId, SceneId or captcha_id. */
const providerKey = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_.-]{1,128}$/, "1-128 of letters, digits, _ . -");
const secretValue = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .refine((v) => /^[\x21-\x7e]+$/.test(v), "printable characters without blanks");

export const PUZZLE_KINDS = ["slider", "click", "rotate"] as const;
export const BUILTIN_CHALLENGE_KINDS = ["image", ...PUZZLE_KINDS] as const;
export const CHALLENGE_ALTERNATIVES = ["image", "pow_high"] as const;

/** Both alternatives issue level 4 passes. Image retains its existing high PoW path. */
export const builtinChallenge = z
  .strictObject({
    provider: z.literal("builtin"),
    kind: z.enum(BUILTIN_CHALLENGE_KINDS),
    alternative: z.enum(CHALLENGE_ALTERNATIVES).optional(),
  })
  .refine((v) => v.kind !== "image" || v.alternative !== "image", {
    path: ["alternative"],
    message: "choose a different challenge",
  });
export type BuiltinChallenge = z.infer<typeof builtinChallenge>;

/** Settings of an interactive provider; secret fields are only written. */
export const challengeProviderInput = z
  .object({
    kind: challengeProviderKind,
    interactive: builtinChallenge.optional(),
    siteKey: z.string().trim().max(128).default(""),
    /** recaptcha_v3 and recaptcha_enterprise. */
    minScore: z.number().int().min(MIN_SCORE_RANGE.min).max(MIN_SCORE_RANGE.max).optional(),
    /** recaptcha_enterprise: the Google Cloud project id. */
    projectId: z
      .string()
      .trim()
      .regex(/^(?:[a-z][a-z0-9-]{4,28}[a-z0-9])?$/, "a Google Cloud project id")
      .default(""),
    /** aliyun: service region and identity prefix. */
    region: z.enum(ALIYUN_REGIONS).optional(),
    prefix: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9]{0,64}$/, "letters and digits")
      .default(""),
    /** The kind's secret fields; omitted keeps the saved ones of the same kind. */
    secret: z.record(z.string(), secretValue).optional(),
  })
  .superRefine((p, ctx) => {
    if (p.kind === "builtin") {
      if (p.secret || p.siteKey)
        ctx.addIssue({ code: "custom", message: "builtin has no credentials", path: ["secret"] });
      return;
    }
    if (p.interactive)
      ctx.addIssue({ code: "custom", message: "builtin only", path: ["interactive"] });
    if (!providerKey.safeParse(p.siteKey).success)
      ctx.addIssue({ code: "custom", message: "a site key is required", path: ["siteKey"] });
    if (p.kind === "recaptcha_enterprise" && !p.projectId)
      ctx.addIssue({ code: "custom", message: "a project id is required", path: ["projectId"] });
    if (p.kind === "aliyun" && !p.prefix)
      ctx.addIssue({ code: "custom", message: "an identity prefix is required", path: ["prefix"] });
    const allowed: readonly string[] = CHALLENGE_PROVIDER_SECRETS[p.kind];
    for (const key of Object.keys(p.secret ?? {}))
      if (!allowed.includes(key))
        ctx.addIssue({ code: "custom", message: "unknown secret field", path: ["secret", key] });
  });

/** An interactive provider as read: public settings and whether the secret is saved. */
const challengeProvider = z.object({
  interactive: builtinChallenge.optional(),
  kind: challengeProviderKind,
  siteKey: z.string(),
  minScore: z.number().int(),
  projectId: z.string(),
  region: z.enum(ALIYUN_REGIONS),
  prefix: z.string(),
  /** Every secret field of the kind is saved. */
  secretSet: z.boolean(),
  updatedAt: isoDateTime.nullable(),
});
export const CHALLENGE_PROVIDER_DEFAULTS: ChallengeProvider = {
  kind: "builtin",
  interactive: { provider: "builtin", kind: "image", alternative: "pow_high" },
  siteKey: "",
  minScore: MIN_SCORE_DEFAULT,
  projectId: "",
  region: "cn",
  prefix: "",
  secretSet: false,
  updatedAt: null,
};
/** Which interactive provider a site uses: the global default, the built-in image, or its own. */
export const INTERACTIVE_PROVIDER_CHOICES = ["global", "builtin", "site"] as const;
const interactiveProviderChoice = z.enum(INTERACTIVE_PROVIDER_CHOICES);
/** CC mitigation levels: normal, then the challenge types. */
export const CC_LEVELS = ["normal", ...challengeTypes] as const;
export const ccLevel = z.enum(CC_LEVELS);

/** Ranges of the site settings (seconds, leading zero bits). */
export const PASS_TTL_RANGE = { min: 300, max: 86400 } as const;
export const POW_DIFFICULTY_RANGE = { min: 8, max: 24 } as const;
export const POW_HIGH_DIFFICULTY_RANGE = { min: 8, max: 26 } as const;
/** Days security events are kept (platform setting). */
export const EVENT_RETENTION_RANGE = { min: 7, max: 365 } as const;
/** Challenge failures within 10 minutes that ban an address (challenge-v2), and the ban. */
export const FAILURE_THRESHOLD_RANGE = { min: 3, max: 100 } as const;
export const FAILURE_BAN_SECONDS_RANGE = { min: 60, max: 86400 } as const;
export const FAILURE_BAN_DEFAULTS = { threshold: 10, banSeconds: 600 } as const;
/** Longest challenge page title or hint, in characters. */
export const CHALLENGE_TEXT_MAX = 200;

/** Plain text without control characters, at most 200 characters. */
const challengeTextValue = z
  .string()
  .trim()
  .refine((s) => [...s].length <= CHALLENGE_TEXT_MAX, `at most ${CHALLENGE_TEXT_MAX} characters`)
  .refine(
    (s) => ![...s].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127),
    "no control characters",
  );
/** Title and hint of a site's challenge pages per language; empty keeps the built-in text. */
export const challengeText = z.object({
  titleZh: challengeTextValue.default(""),
  hintZh: challengeTextValue.default(""),
  titleEn: challengeTextValue.default(""),
  hintEn: challengeTextValue.default(""),
});
export const CHALLENGE_TEXT_DEFAULTS: ChallengeText = {
  titleZh: "",
  hintZh: "",
  titleEn: "",
  hintEn: "",
};
/** Ban an address after `threshold` challenge failures within 10 minutes (challenge-v2). */
export const failureBan = z.object({
  enabled: z.boolean(),
  threshold: z.number().int().min(FAILURE_THRESHOLD_RANGE.min).max(FAILURE_THRESHOLD_RANGE.max),
  banSeconds: z
    .number()
    .int()
    .min(FAILURE_BAN_SECONDS_RANGE.min)
    .max(FAILURE_BAN_SECONDS_RANGE.max),
});

const count = (max: number) => z.number().int().min(0).max(max);

/**
 * Thresholds of a CC policy; every rate is in requests per second over a
 * sliding window and 0 turns its trigger off. Decisions are local to each
 * node, so thresholds apply per node.
 */
export const ccThresholds = z.object({
  /** Highest level the policy may reach. */
  maxLevel: challengeType,
  /** At the captcha level, challenge with the high-difficulty proof of work instead. */
  highPowInsteadOfCaptcha: z.boolean(),
  windowSeconds: z.number().int().min(5).max(60),
  siteQps: count(1_000_000),
  /** Only attacked paths are escalated. */
  urlQps: count(1_000_000),
  /** Addresses over this rate are banned automatically for ipBanSeconds. */
  ipQps: count(1_000_000),
  ipBanSeconds: z.number().int().min(60).max(86400),
  /** Origin errors (5xx and failed attempts) in percent of origin requests. */
  originErrorPercent: count(100),
  /** Origin requests in the window before the error rate counts. */
  originErrorMinRequests: count(1_000_000),
  /** A trigger that holds this long raises the level by one step. */
  escalateAfterSeconds: z.number().int().min(1).max(3600),
  /** Without triggers for this long, the level falls by one step. */
  cooldownSeconds: z.number().int().min(1).max(86400),
});

/**
 * The platform's CC template (system setting `cc_template`).
 * @alias ccThresholds
 */
export const ccTemplate = ccThresholds;
export const CC_TEMPLATE_DEFAULTS: CcThresholds = {
  maxLevel: "captcha",
  highPowInsteadOfCaptcha: false,
  windowSeconds: 10,
  siteQps: 1000,
  urlQps: 200,
  ipQps: 50,
  ipBanSeconds: 600,
  originErrorPercent: 50,
  originErrorMinRequests: 100,
  escalateAfterSeconds: 10,
  cooldownSeconds: 60,
};

/** Preset levels of the CC, challenge and CRS settings; "standard" is each one's default. */
export const PRESET_LEVELS = ["loose", "standard", "strict"] as const;
export type PresetLevel = (typeof PRESET_LEVELS)[number];

/** The preset level whose every setting `value` has, or null (custom settings). */
export function matchPreset<T extends object>(
  presets: Record<PresetLevel, T>,
  value: T,
): PresetLevel | null {
  return (
    PRESET_LEVELS.find((level) =>
      Object.entries(presets[level]).every(([key, want]) => value[key as keyof T] === want),
    ) ?? null
  );
}

/**
 * CC presets. Loose triples the rates (bursty legitimate traffic: APIs, pages with many
 * assets, many users behind one NAT), tolerates more origin errors, escalates more slowly,
 * bans briefly and stops at proof of work, so no visitor meets a captcha. Strict divides the
 * rates by about three, reacts to origin errors earlier, escalates faster, bans for an hour
 * and cools down slowly so the level does not flap during an attack.
 */
export const CC_PRESETS: Record<PresetLevel, CcThresholds> = {
  loose: {
    maxLevel: "pow",
    highPowInsteadOfCaptcha: false,
    windowSeconds: 10,
    siteQps: 3000,
    urlQps: 600,
    ipQps: 150,
    ipBanSeconds: 300,
    originErrorPercent: 70,
    originErrorMinRequests: 200,
    escalateAfterSeconds: 20,
    cooldownSeconds: 60,
  },
  standard: CC_TEMPLATE_DEFAULTS,
  strict: {
    maxLevel: "captcha",
    highPowInsteadOfCaptcha: false,
    windowSeconds: 10,
    siteQps: 300,
    urlQps: 60,
    ipQps: 20,
    ipBanSeconds: 3600,
    originErrorPercent: 30,
    originErrorMinRequests: 50,
    escalateAfterSeconds: 5,
    cooldownSeconds: 300,
  },
};

/** Pass lifetime and proof-of-work difficulties of a site's challenges. */
export interface ChallengePreset {
  passTtlSeconds: number;
  powDifficulty: number;
  powHighDifficulty: number;
}
/**
 * Challenge presets; each extra bit doubles a proof of work. Loose needs a quarter of the
 * standard work (about 16k hashes) and keeps passes an hour; strict four times as much (about
 * 260k hashes) and asks again after 15 minutes.
 */
export const CHALLENGE_PRESETS: Record<PresetLevel, ChallengePreset> = {
  loose: { passTtlSeconds: 3600, powDifficulty: 14, powHighDifficulty: 18 },
  standard: { passTtlSeconds: 1800, powDifficulty: 16, powHighDifficulty: 20 },
  strict: { passTtlSeconds: 900, powDifficulty: 18, powHighDifficulty: 22 },
};

/** A site's CC policy; with followTemplate the thresholds come from the platform template. */
export const siteCcPolicy = ccThresholds.extend({
  enabled: z.boolean(),
  followTemplate: z.boolean(),
});

const siteProtection = z.object({
  siteId: uuid,
  /** Challenge every GET/HEAD request without a valid pass. */
  underAttack: z.boolean(),
  underAttackChallenge: challengeKind,
  passTtlSeconds: z.number().int(),
  powDifficulty: z.number().int(),
  powHighDifficulty: z.number().int(),
  /** The policy (off and following the template until first saved); thresholds are the template's while following it. */
  cc: siteCcPolicy,
  /** The platform's current CC template. */
  ccTemplate: ccThresholds,
  /** Thresholds the nodes use; null while the policy is off. */
  effectiveCc: ccThresholds.nullable(),
  /** Record the JA4 fingerprint in sampled access logs. */
  logJa4: z.boolean(),
  /** Skip Under Attack and CC challenges for verified search engine crawlers (challenge-v2). */
  allowVerifiedBots: z.boolean(),
  /** Title and hint of the challenge pages (challenge-v2). */
  challengeText: challengeText,
  /** Ban after repeated challenge failures (challenge-v2). */
  failureBan: failureBan,
  /** Widget of the interactive challenge: the global default, the built-in image or the site's (challenge-v3). */
  interactiveProvider: interactiveProviderChoice,
  /** The site's own provider (used with interactiveProvider "site"). */
  provider: challengeProvider,
  /** The global default provider (system settings). */
  globalProvider: challengeProvider,
  /** Under Attack is on for every site (system settings). */
  platformUnderAttack: z.boolean(),
  updatedAt: isoDateTime.nullable(),
});

/** Changes only the fields given; `cc` fields merge into the saved policy. */
export const siteProtectionUpdateInput = z
  .object({
    id: uuid,
    underAttack: z.boolean().optional(),
    underAttackChallenge: challengeKind.optional(),
    passTtlSeconds: z.number().int().min(PASS_TTL_RANGE.min).max(PASS_TTL_RANGE.max).optional(),
    powDifficulty: z
      .number()
      .int()
      .min(POW_DIFFICULTY_RANGE.min)
      .max(POW_DIFFICULTY_RANGE.max)
      .optional(),
    /** At least powDifficulty. */
    powHighDifficulty: z
      .number()
      .int()
      .min(POW_HIGH_DIFFICULTY_RANGE.min)
      .max(POW_HIGH_DIFFICULTY_RANGE.max)
      .optional(),
    cc: siteCcPolicy.partial().optional(),
    logJa4: z.boolean().optional(),
    allowVerifiedBots: z.boolean().optional(),
    /** Replaces the texts. */
    challengeText: challengeText.optional(),
    failureBan: failureBan.optional(),
    interactiveProvider: interactiveProviderChoice.optional(),
    /** Replaces the site's own provider; secret fields left out keep the saved ones of the same kind. */
    provider: challengeProviderInput.optional(),
    interactive: builtinChallenge.optional(),
  })
  .refine(
    (v) =>
      !v.interactive ||
      (!v.provider && (!v.interactiveProvider || v.interactiveProvider === "site")),
    {
      path: ["interactive"],
      message: "use one site provider",
    },
  );

/** Platform protection (system setting `protection_settings`). */
export const protectionSettings = z.object({
  /** Under Attack for every site of every cluster. */
  underAttack: z.boolean(),
  underAttackChallenge: challengeKind,
  eventRetentionDays: z
    .number()
    .int()
    .min(EVENT_RETENTION_RANGE.min)
    .max(EVENT_RETENTION_RANGE.max),
});
/** The platform protection with the global interactive provider, as read. */
export const protectionSettingsView = protectionSettings.extend({
  provider: challengeProvider,
  challengeV4Available: z.boolean(),
});
/** Platform protection changes; `provider` replaces the global interactive provider. */
export const protectionSettingsInput = protectionSettings
  .extend({
    provider: challengeProviderInput.optional(),
    interactive: builtinChallenge.optional(),
  })
  .refine((v) => !v.interactive || !v.provider, {
    path: ["interactive"],
    message: "use one global provider",
  });
export const PROTECTION_SETTINGS_DEFAULTS: ProtectionSettings = {
  underAttack: false,
  underAttackChallenge: "js",
  eventRetentionDays: 30,
};

export const securityEventKind = z.enum(["site_level", "path_level", "ip_banned"]);
const topCount = z.object({ value: z.string(), count: z.number() });

const securityEvent = z.object({
  id: uuid,
  /** Null once the node is deleted. */
  node: z.object({ id: uuid, name: z.string() }).nullable(),
  occurredAt: isoDateTime,
  kind: securityEventKind,
  /** Level after and before the change (site_level, path_level). */
  level: z.string(),
  previousLevel: z.string(),
  /** Path of a path_level event. */
  path: z.string(),
  /** Address of an ip_banned event. */
  address: z.string(),
  /** site_qps, url_qps, ip_qps, origin_error_rate or cooldown. */
  metric: z.string(),
  observed: z.number(),
  threshold: z.number(),
  topIps: z.array(topCount),
  topPaths: z.array(topCount),
});

const securityEventList = z.object({
  items: z.array(securityEvent),
  total: z.number().int(),
});

const securityEventListInput = z.object({
  id: uuid,
  kind: securityEventKind.optional(),
  /** Only events of the last this many hours. */
  hours: z.coerce.number().int().min(1).max(720).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
});

/** Current CC level of a site on each active node of its cluster. */
const siteSecurityState = z.object({
  nodes: z.array(
    z.object({
      id: uuid,
      name: z.string(),
      online: z.boolean(),
      level: ccLevel,
      /** Paths challenged above the site's level. */
      escalatedPaths: z.number().int(),
      reportedAt: isoDateTime.nullable(),
    }),
  ),
  /** Heaviest addresses and paths of the events in the last `hours` (approximate). */
  topIps: z.array(topCount),
  topPaths: z.array(topCount),
  hours: z.number().int(),
});

const idParam = z.object({ id: uuid });

/** Under Attack, CC policy, passes and JA4 logging of a site. */
export const protectionContract = {
  get: oc
    .route({ method: "GET", path: "/sites/{id}/protection", tags: ["protection"] })
    .input(idParam)
    .output(siteProtection),
  update: oc
    .route({ method: "PATCH", path: "/sites/{id}/protection", tags: ["protection"] })
    .input(siteProtectionUpdateInput)
    .output(siteProtection),
};

/** CC mitigation state and events of a site. */
export const securityContract = {
  state: oc
    .route({ method: "GET", path: "/sites/{id}/security", tags: ["protection"] })
    .input(idParam.extend({ hours: z.coerce.number().int().min(1).max(720).default(24) }))
    .output(siteSecurityState),
  events: oc
    .route({ method: "GET", path: "/sites/{id}/security/events", tags: ["protection"] })
    .input(securityEventListInput)
    .output(securityEventList),
};

export type ChallengeType = z.infer<typeof challengeType>;
export type ChallengeKind = z.infer<typeof challengeKind>;
export type ChallengeProviderKind = z.infer<typeof challengeProviderKind>;
export type ChallengeProvider = z.infer<typeof challengeProvider>;
export type ChallengeProviderInput = z.input<typeof challengeProviderInput>;
export type InteractiveProviderChoice = z.infer<typeof interactiveProviderChoice>;
export type ProtectionSettingsView = z.infer<typeof protectionSettingsView>;
export type ProtectionSettingsInput = z.input<typeof protectionSettingsInput>;
export type ChallengeText = z.infer<typeof challengeText>;
export type FailureBan = z.infer<typeof failureBan>;
export type CcLevel = z.infer<typeof ccLevel>;
export type CcThresholds = z.infer<typeof ccThresholds>;
export type SiteCcPolicy = z.infer<typeof siteCcPolicy>;
export type SiteProtection = z.infer<typeof siteProtection>;
export type SiteProtectionUpdateInput = z.infer<typeof siteProtectionUpdateInput>;
export type ProtectionSettings = z.infer<typeof protectionSettings>;
export type SecurityEvent = z.infer<typeof securityEvent>;
export type SecurityEventKind = z.infer<typeof securityEventKind>;
export type SiteSecurityState = z.infer<typeof siteSecurityState>;
