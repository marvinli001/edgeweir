import { oc } from "@orpc/contract";
import * as z from "zod";
import { aiCrawlSiteSettings } from "./ai-crawl";
import { bulkRedirectsInput } from "./bulk-redirects";
import { DEFAULT_COMPRESSION_TYPES, tlsSettings } from "./certificates";
import { siteErrorPagesInput } from "./error-pages";
import { imageConvertSettings } from "./image-convert";
import { failureBan, siteCcPolicy, siteProtectionUpdateInput } from "./protection";
import { siteRuleInput } from "./rules";
import { cacheKeyPolicy, cacheRuleInput, contentSettings, originSettings, uuid } from "./schemas";
import { SITE_COPY_PARTS } from "./site-copy";
import { MAX_BATCH_SITES } from "./site-tags";
import { streamPolicies } from "./stream-policies";
import { siteWafUpdateInput, wafCategoryPolicy } from "./waf";

// Only the reviewed wire fields cross the site boundary. Never accept a generic copy value.
const part = z.enum(SITE_COPY_PARTS);
const sensitive =
  /secret|authorization|cookie|password|bearer|(?:private|api|access|signing|session)[._ -]?key|token|credential|signature|密钥|密码|口令|令牌|凭据|[a-z0-9_-]{32}/i;
export const templateLabel = z
  .string()
  .trim()
  .max(100)
  .regex(/^[\p{L}\p{N} _().-]+$/u)
  .refine((s) => !sensitive.test(s));
const path = z
  .string()
  .max(128)
  .regex(/^\/[a-z0-9./-]*$/)
  .refine((s) => !sensitive.test(s) && !/(?:\/\/|\.\.|[a-z0-9]{17})/i.test(s));
const listSlot = z.string().regex(/^list[1-9][0-9]{0,2}$/);
const domainSlot = z.string().regex(/^domain[1-9][0-9]?\.invalid$/);
const groupSlot = z.string().regex(/^group[1-9][0-9]?$/);
const expression = z
  .string()
  .max(256)
  .refine((s) => {
    if (
      /^(?:true|false|ip\.src in \$list[1-9][0-9]{0,2}|http\.request\.method eq "(?:GET|POST|HEAD|OPTIONS)")$/.test(
        s,
      )
    )
      return true;
    const p =
      /^(?:starts_with\(http\.request\.uri\.path, "([^"]+)"\)|http\.request\.uri\.path eq "([^"]+)")$/.exec(
        s,
      );
    return !!p && path.safeParse(p[1] ?? p[2]).success;
  });
const rule = z
  .strictObject({
    name: templateLabel.refine(
      (name) => !/\b(?:[a-z0-9-]+\.)+[a-z]{2,}\b|\b(?:\d{1,3}\.){3}\d{1,3}\b/i.test(name),
    ),
    enabled: z.boolean(),
    phase: siteRuleInput.shape.phase,
    expression,
    action: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("block"), statusCode: z.literal([403, 451]) }),
      z.strictObject({ kind: z.literal("allow") }),
      z.strictObject({ kind: z.literal("close") }),
      z.strictObject({
        kind: z.literal("origin"),
        originGroup: groupSlot,
        hostHeader: z.literal(""),
        sni: z.literal(""),
        port: z.literal(0),
      }),
    ]),
  })
  .refine((r) => siteRuleInput.safeParse(r).success);
const c = cacheRuleInput.shape;
const cacheRule = z
  .strictObject({
    priority: c.priority.unwrap(),
    expression,
    statusCodes: c.statusCodes.unwrap(),
    minSizeBytes: c.minSizeBytes.unwrap(),
    maxSizeBytes: c.maxSizeBytes.unwrap(),
    action: c.action.unwrap(),
    edgeTtlSeconds: c.edgeTtlSeconds.unwrap(),
    originCacheControl: c.originCacheControl.unwrap(),
    staleWhileRevalidateSeconds: c.staleWhileRevalidateSeconds.unwrap(),
    staleIfErrorSeconds: c.staleIfErrorSeconds.unwrap(),
    cacheAuthorized: c.cacheAuthorized.unwrap(),
    browserTtlSeconds: c.browserTtlSeconds.unwrap(),
    cacheSetCookie: c.cacheSetCookie.unwrap(),
  })
  .refine((r) => cacheRuleInput.safeParse(r).success);
const tls = tlsSettings.shape;
const types = z
  .array(z.enum([...DEFAULT_COMPRESSION_TYPES, "application/xml", "text/xml", "application/wasm"]))
  .max(32);
const p = siteProtectionUpdateInput.shape;
const o = originSettings.shape;
const ai = aiCrawlSiteSettings.shape;
const snapshotParts = z
  .strictObject({
    cacheRules: z
      .array(cacheRule)
      .max(64)
      .refine((rows) => new Set(rows.map((r) => r.priority)).size === rows.length),
    cacheKey: z.strictObject({
      cacheKey: z.strictObject({
        query: cacheKeyPolicy.shape.query.unwrap(),
        queryParams: z
          .array(z.enum(["utm_*", "v", "id", "lang", "page", "size", "width", "height", "format"]))
          .max(32),
        sortQuery: z.boolean(),
        deviceType: z.boolean(),
        includeHost: z.boolean(),
      }),
      rangeSlice: z.boolean(),
    }),
    cacheTag: z.strictObject({ keepCacheTag: z.boolean() }),
    compression: z.strictObject({
      brotli: z.boolean(),
      brotliLevel: tls.brotliLevel.unwrap(),
      brotliMinLength: tls.brotliMinLength.unwrap(),
      brotliTypes: types,
      zstd: z.boolean(),
      zstdLevel: tls.zstdLevel.unwrap(),
      zstdMinLength: tls.zstdMinLength.unwrap(),
      zstdTypes: types,
      gzip: z.boolean(),
      gzipLevel: tls.gzipLevel.unwrap(),
      gzipMinLength: tls.gzipMinLength.unwrap(),
      gzipTypes: types,
      compressMaxLength: tls.compressMaxLength.unwrap(),
    }),
    https: z.strictObject({
      forceHttps: z.boolean(),
      hstsMaxAge: tls.hstsMaxAge.unwrap(),
      hstsIncludeSubdomains: z.boolean(),
      hstsPreload: z.boolean(),
      minimumVersion: tls.minimumVersion.unwrap(),
      cipherProfile: tls.cipherProfile.unwrap(),
      http2: z.boolean(),
      http3: z.boolean(),
      ocspStapling: z.boolean(),
      redirectStatus: tls.redirectStatus.unwrap(),
      redirectPort: tls.redirectPort.unwrap(),
    }),
    rules: z.strictObject({
      rules: z.array(rule).max(64),
      rulesBodyLimit: contentSettings.shape.rulesBodyLimit.unwrap(),
    }),
    bulkRedirects: z
      .array(
        z.strictObject({
          source: path,
          target: path,
          statusCode: z.literal([301, 302, 307, 308]),
          preserveQuery: z.boolean(),
        }),
      )
      .max(5000)
      .refine((redirects) => bulkRedirectsInput.shape.redirects.safeParse(redirects).success),
    errorPages: z.strictObject({
      pages: z
        .array(
          z.strictObject({
            status: z.union([z.int(), z.enum(["4xx", "5xx"])]),
            template: z
              .string()
              .max(200)
              .regex(
                /^(?:<\/?(?:h1|p)>|\{\{(?:path|status|request_id)\}\}|[0-9 ]|Not Found|Forbidden|Error|gone|Unavailable)*$/,
              ),
            redirectUrl: z.union([z.literal(""), path]),
            responseStatus: z.int(),
          }),
        )
        .max(13)
        .refine((pages) => siteErrorPagesInput.shape.pages.safeParse(pages).success),
      interceptOriginErrors: z.boolean(),
    }),
    waf: siteWafUpdateInput
      .pick({ mode: true, paranoiaLevel: true, anomalyThreshold: true, requestBodyLimit: true })
      .required()
      .strict()
      .extend({
        categoryPolicy: wafCategoryPolicy
          .extend({
            catalogVersion: z
              .string()
              .regex(/^crs-[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}-v[0-9]{1,3}$/),
          })
          .nullable(),
      }),
    protection: z
      .strictObject({
        underAttack: z.boolean(),
        underAttackChallenge: p.underAttackChallenge.unwrap(),
        passTtlSeconds: p.passTtlSeconds.unwrap(),
        powDifficulty: p.powDifficulty.unwrap(),
        powHighDifficulty: p.powHighDifficulty.unwrap(),
        allowVerifiedBots: z.boolean(),
        cc: siteCcPolicy.strict().nullable(),
        failureBanEnabled: z.boolean(),
        failureThreshold: failureBan.shape.threshold,
        failureBanSeconds: failureBan.shape.banSeconds,
      })
      .refine((v) => v.powHighDifficulty >= v.powDifficulty),
    accessControl: z.strictObject({
      siteLists: z.strictObject({
        allowListIds: z.array(listSlot).max(16),
        blockListIds: z.array(listSlot).max(16),
      }),
    }),
    originSettings: z
      .strictObject({
        streamPolicies: streamPolicies.refine((rows) =>
          rows.every(
            (row) =>
              domainSlot.safeParse(row.host).success &&
              path.safeParse(row.path ?? row.pathPrefix).success,
          ),
        ),
        policy: o.policy.unwrap(),
        maxFails: o.maxFails.unwrap(),
        recoverySeconds: o.recoverySeconds.unwrap(),
        connectTimeoutMs: o.connectTimeoutMs.unwrap(),
        sendTimeoutMs: o.sendTimeoutMs.unwrap(),
        readTimeoutMs: o.readTimeoutMs.unwrap(),
        keepalive: z.boolean(),
        keepaliveIdleSeconds: o.keepaliveIdleSeconds.unwrap(),
        keepaliveMaxRequests: o.keepaliveMaxRequests.unwrap(),
        protocol: o.protocol.unwrap(),
        grpc: z.boolean(),
        tries: o.tries.unwrap(),
        statusRetry: z.boolean(),
        websocket: z.boolean(),
      })
      .refine((v) => !v.grpc || v.protocol === "http2"),
    logs: z.strictObject({
      sampleRate: z.int().min(0).max(10000),
      logBlocked: z.boolean(),
      logQuery: z.boolean(),
      logPeer: z.boolean(),
      logJa4: z.boolean(),
    }),
    imageConvert: imageConvertSettings.strict(),
    markdown: z.strictObject({
      enabled: z.boolean(),
      includePrefixes: z.array(path).max(32),
      excludePrefixes: z.array(path).max(32),
    }),
    aiCrawl: z.strictObject({
      crawlers: ai.crawlers,
      operators: ai.operators,
      impersonators: ai.impersonators,
      challenge: ai.challenge,
      blockStatus: ai.blockStatus,
      robots: ai.robots.strict(),
    }),
  })
  .partial();
export const siteSnapshot = z.strictObject({ schemaVersion: z.literal(1), parts: snapshotParts });
export type SiteSnapshot = z.infer<typeof siteSnapshot>;
export type TemplatePart = keyof SiteSnapshot["parts"];
const slot = z.strictObject({
  key: z.string(),
  kind: z.enum(["ipList", "originGroup", "provider", "certificate", "domain"]),
});
const excluded = z.strictObject({ part, reason: z.enum(["credentials", "unsafe", "managed"]) });
const snapshotInfo = z.object({
  snapshot: siteSnapshot,
  slots: z.array(slot),
  requiredFeatures: z.array(z.string()),
  digest: z.string(),
});
export type SnapshotInfo = z.infer<typeof snapshotInfo>;
const header = z.object({
  id: uuid,
  name: z.string(),
  description: z.string(),
  archived: z.boolean(),
  version: z.int(),
  creator: z.string(),
  createdAt: z.string(),
});
const version = snapshotInfo.extend({
  version: z.int(),
  creator: z.string(),
  createdAt: z.string(),
});
const details = header.extend({ versions: z.array(version) });
export type TemplateDetails = z.infer<typeof details>;
const edit = {
  name: templateLabel,
  description: z.union([templateLabel, z.literal("")]),
  snapshot: siteSnapshot,
};
const ref = z.strictObject({ id: uuid, version: z.int().positive() });
export const templateSource = z.strictObject({ library: ref.optional(), snapshot: siteSnapshot });
export type TemplateSource = z.infer<typeof templateSource>;
const target = z.strictObject({
  siteId: uuid,
  bindings: z
    .array(
      z.strictObject({
        key: z.union([listSlot, groupSlot, domainSlot, z.enum(["provider", "certificate"])]),
        value: z.union([uuid, z.literal("current")]),
      }),
    )
    .max(256),
});
export type TemplateTarget = z.infer<typeof target>;
const risk = z.enum(["clear", "hsts", "host", "logs", "access"]);
const ticket = z.strictObject({
  revision: z.string().regex(/^[a-f0-9]{64}$/),
  expiresAt: z.int(),
  risks: z.array(risk).max(5),
  signature: z.string().regex(/^[a-f0-9]{64}$/),
});
export type TemplateTicket = z.infer<typeof ticket>;
const change = z.object({
  part,
  added: z.int(),
  modified: z.int(),
  removed: z.int(),
  before: z.string(),
  after: z.string(),
});
const previewRow = z.object({
  siteId: uuid,
  changes: z.array(change),
  error: z.string().nullable(),
  ticket: ticket.nullable(),
});
export type TemplatePreviewRow = z.infer<typeof previewRow>;
export const templateSubmission = target.extend({ ticket, confirm: z.array(risk).max(5) });
const batch = <T extends z.ZodType<{ siteId: string }>>(schema: T) =>
  z
    .array(schema)
    .min(1)
    .max(MAX_BATCH_SITES)
    .refine((rows) => new Set(rows.map((r) => r.siteId.toLowerCase())).size === rows.length);
const preview = templateSource.extend({ targets: batch(target) });
const apply = templateSource.extend({ requestId: uuid, targets: batch(templateSubmission) });
export type TemplateApply = z.infer<typeof apply>;
const runId = z.strictObject({ id: uuid });
const runHeader = z.object({ id: uuid, requestId: uuid, createdAt: z.string() });
const run = runHeader.extend({
  source: templateSource,
  slots: z.array(slot),
  items: z.array(
    z.object({
      target,
      name: z.string(),
      status: z.enum(["queued", "succeeded", "failed", "restored", "conflict"]),
      attempts: z.int(),
      error: z.string().nullable(),
      revision: z.int().nullable(),
      restoredRevision: z.int().nullable(),
      updatedAt: z.string(),
      changed: z.array(part),
      conflicts: z.array(
        z.object({ part, before: z.string(), after: z.string(), current: z.string() }),
      ),
    }),
  ),
});
export type TemplateRun = z.infer<typeof run>;
const route = <M extends "POST" | "GET" | "PUT" | "DELETE", P extends "" | `/${string}`>(
  method: M,
  path: P,
) => oc.route({ method, path: `/site-templates${path}`, tags: ["sites"] });
export const siteTemplatesContract = {
  list: route("GET", "").output(z.array(header)),
  create: route("POST", "").input(z.strictObject(edit)).output(details),
  get: route("GET", "/{id}").input(runId).output(details),
  update: route("PUT", "/{id}").input(ref.extend(edit)).output(details),
  archive: route("DELETE", "/{id}")
    .input(ref.extend({ version: z.coerce.number().int().positive() }))
    .output(header),
  restoreVersion: route("POST", "/{id}/versions")
    .input(ref.extend({ from: z.int().positive() }))
    .output(details),
  exportSnapshot: route("POST", "/export")
    .input(z.strictObject({ siteId: uuid, parts: z.array(part).min(1).max(17) }))
    .output(snapshotInfo.extend({ excluded: z.array(excluded) })),
  resources: route("GET", "/resources/{id}")
    .input(runId)
    .output(
      z.object({
        lists: z.array(z.object({ id: uuid, name: z.string() })),
        domains: z.array(z.object({ id: uuid, name: z.string() })),
        groups: z.array(z.object({ id: uuid, group: z.string() })),
      }),
    ),
  preview: route("POST", "/preview").input(preview).output(z.array(previewRow)),
  start: route("POST", "/runs").input(apply).output(run),
  apply: route("POST", "/apply").input(apply).output(run),
  runs: route("GET", "/runs").output(z.array(runHeader)),
  run: route("GET", "/runs/{id}").input(runId).output(run),
  resume: route("POST", "/runs/{id}/resume").input(runId).output(run),
  retry: route("POST", "/runs/{id}/retry")
    .input(runId.extend({ target: templateSubmission }))
    .output(run),
  restore: route("POST", "/runs/{id}/restore")
    .input(runId.extend({ siteId: uuid, confirm: z.literal(true) }))
    .output(run),
};
