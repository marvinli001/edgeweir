import * as z from "zod";

const header = z
  .string()
  .regex(/^[!#$%&'*+.^_`|~0-9a-z-]{1,64}$/i)
  .transform((name) => name.toLowerCase())
  .refine(
    (name) =>
      !["authorization", "proxy-authorization", "cookie", "set-cookie", "x-api-key"].includes(name),
  );
const headers = z.record(header, z.string().max(4096));
const state = z.enum(["missing", "disabled", "masked", "truncated"]);
export const replaySample = z.strictObject({
  host: z.string().max(253).optional(),
  method: z
    .string()
    .regex(/^[A-Z]{1,32}$/)
    .optional(),
  rawPath: z
    .string()
    .max(8192)
    .regex(/^\/[^?#\p{Cc}]*$/u)
    .optional(),
  query: z.string().optional(),
  headers: headers.optional(),
  ip: z.union([z.ipv4(), z.ipv6()]).optional(),
  peerIp: z.union([z.ipv4(), z.ipv6()]).optional(),
  scheme: z.enum(["http", "https"]).optional(),
  version: z.enum(["HTTP/1.0", "HTTP/1.1", "HTTP/2.0", "HTTP/3.0"]).optional(),
  port: z.number().int().min(1).max(65535).optional(),
  requestId: z.string().max(128).optional(),
  timestamp: z.number().int().nonnegative().optional(),
  ja4: z.string().max(64).optional(),
  country: z.string().max(2).optional(),
  subdivision: z.string().max(32).optional(),
  asn: z.number().int().nonnegative().optional(),
  asName: z.string().max(256).optional(),
  body: z
    .string()
    .refine((body) => new TextEncoder().encode(body).length <= 16384)
    .optional(),
  response: z
    .strictObject({
      status: z.number().int().min(100).max(599),
      headers: headers.optional(),
      cacheStatus: z.string().max(32).optional(),
    })
    .optional(),
  unavailable: z
    .record(
      z
        .string()
        .regex(
          /^(?:http\.(?:request\.(?:body\.raw|uri\.query|headers\.[a-z0-9-]+)|response\.headers\.[a-z0-9-]+)|tls\.ja4)$/,
        ),
      state,
    )
    .optional(),
});
export const replaySource = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("synthetic"), sample: replaySample }),
  z.strictObject({
    kind: z.literal("log"),
    ref: z.string().min(1).max(128),
    time: z.iso.datetime(),
  }),
]);
const decision = z.enum(["pass", "stop"]);
export const assumptions = z.strictObject({
  admission: decision.optional(),
  bans: decision.optional(),
  maintenance: decision.optional(),
  cc: decision.optional(),
  extension: decision.optional(),
  auth: decision.optional(),
  api_security: decision.optional(),
  rate_limit: decision.optional(),
  challenge: decision.optional(),
  protection: decision.optional(),
  ai_crawl: decision.optional(),
  extension_late: decision.optional(),
  body_limit: decision.optional(),
});
const step = z.object({
  branch: z.number(),
  phase: z.string(),
  scope: z.enum(["platform", "site"]).optional(),
  ruleId: z.string().optional(),
  match: z.union([z.boolean(), z.literal("unknown")]).optional(),
  action: z.string(),
  status: z.number().optional(),
  reason: z.string().optional(),
  fields: z.record(z.string(), z.union([state, z.enum(["present", "empty"])])).optional(),
  changes: z.array(z.string()).optional(),
});
const result = z.object({
  action: z.string(),
  status: z.number().optional(),
  steps: z.array(step).max(256),
  branches: z.number().max(16),
  truncated: z.boolean(),
});
export const simulationResult = z.object({
  revision: z.number(),
  bulkRedirectPath: z.literal("original"),
  observed: z
    .object({
      time: z.string(),
      requestId: z.string(),
      status: z.number(),
      blockReason: z.string(),
      blockRuleId: z.string(),
      ruleIds: z.array(z.string()),
      wafRuleIds: z.array(z.number()),
      wafBlocked: z.boolean(),
      tlsVersion: z.string(),
    })
    .nullable(),
  baseline: result,
  candidate: result.nullable(),
  differences: z.array(z.string()),
  firstDifference: z.string().nullable(),
  missingFields: z.array(z.string()),
  limitations: z.array(z.string()),
  overrides: z.array(z.string()),
});
