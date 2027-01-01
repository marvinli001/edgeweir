import { oc } from "@orpc/contract";
import * as z from "zod";
import { type Cidr, cidrContains, formatIp, normalizeCidr, parseCidr, parseIp } from "./addresses";
import { isoDateTime, uuid } from "./schemas";

/**
 * Node extensions (docs/reference/extensions.md): signed Lua packages in the
 * format edgeweir-node-extension-v1, installed by the operator and run by
 * nodes with feature extensions-v1. The manifest rules and the configuration
 * schema subset live here so that the server and the web console agree.
 */
export const EXTENSION_FORMAT = "edgeweir-node-extension-v1";
export const EXTENSIONS_FEATURE = "extensions-v1";
/** Nodes that run Lua API 2 packages (extension version 1.1). */
export const EXTENSIONS_V2_FEATURE = "extensions-v2";
/** Node scope, including dedicated HTTP listeners; not implied by Lua API 2. */
export const EXTENSIONS_NODE_FEATURE = "extensions-node-v1";
export const EXTENSIONS_CACHE_ONLY_FEATURE = "extensions-cache-only-v1";
export const EXTENSIONS_EARLY_HINTS_FEATURE = "extensions-early-hints-v1";
/** Declared names per Lua API: log fields and counters. */
const API_LIMITS = {
  1: { logFields: 8, counters: 8 },
  2: { logFields: 16, counters: 32 },
} as const;

export const EXTENSION_LIMITS = {
  archiveBytes: 4 * 1024 * 1024,
  unpackedBytes: 16 * 1024 * 1024,
  entries: 512,
  fileBytes: 4 * 1024 * 1024,
  manifestBytes: 64 * 1024,
  pathBytes: 200,
} as const;

/** Package limits of an extension with a sidecar (version 1.1). */
export const EXTENSION_SIDECAR_LIMITS = {
  archiveBytes: 64 * 1024 * 1024,
  unpackedBytes: 192 * 1024 * 1024,
  fileBytes: 96 * 1024 * 1024,
} as const;

/** Upper bounds of the manifest's `data` member (version 1.1). */
const EXTENSION_DATA_LIMITS = {
  maxBytes: 25165824,
  maxItems: 32,
  maxTotalBytes: 268435456,
} as const;

/** Name of a per-site data item and of a sidecar binary. */
const EXTENSION_DATA_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

const EXTENSION_ID_RE = /^[a-z][a-z0-9-]{1,38}[a-z0-9]$/;
const RESERVED_IDS = new Set([
  "edgeweir",
  "core",
  "challenge",
  "session",
  "health",
  "ext",
  "settings",
  "verify",
]);
export const EXTENSION_PUBLISHER_RE = /^[a-z0-9]([a-z0-9.-]{0,61}[a-z0-9])?$/;
const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?$/;
const NAME_RE = /^[a-z][a-z0-9_]{0,31}$/;

/** Maximum distinct names in a node's site-minute and in a stats response. */
export const MAX_EXTENSION_COUNTERS = 64;

export function isExtensionCounter(key: string): boolean {
  const [prefix, id, name, extra] = key.split(".", 4);
  return (
    prefix === "ext" &&
    id !== undefined &&
    EXTENSION_ID_RE.test(id) &&
    !RESERVED_IDS.has(id) &&
    name !== undefined &&
    NAME_RE.test(name) &&
    extra === undefined
  );
}
const SHORT_NAME_RE = /^[a-z][a-z0-9_]{0,15}$/;
const ENDPOINT_PATH_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const SIDECAR_ENV_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
const utf8Length = (value: string) => new TextEncoder().encode(value).length;

const EXTENSION_HOOKS = [
  "init",
  "cache_check",
  "access",
  "access_late",
  "header_filter",
  "body_filter",
  "log",
  "endpoint",
  "listen",
] as const;
const NODE_HOOKS = new Set(["init", "log", "listen"]);
const NODE_CAPABILITIES = new Set(["request_body", "http_client", "timers"]);
const EXTENSION_CAPABILITIES = [
  "verdicts",
  "request_headers",
  "request_body",
  "response_headers",
  "html_inject",
  "body_rewrite",
  "http_client",
  "timers",
  "sidecar",
  "cache_only",
  "early_hints",
] as const;
const EXTENSION_ENDPOINT_METHODS = ["GET", "HEAD", "POST", "PUT", "DELETE", "OPTIONS"] as const;
const EXTENSION_FIELD_TYPES = ["string", "number", "boolean"] as const;

// ---------------------------------------------------------------------------
// Semantic versions and ranges

export interface SemVer {
  major: number;
  minor: number;
  patch: number;
  pre: string[];
}

function parseSemver(value: string): SemVer | null {
  const match = SEMVER_RE.exec(value);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    pre: match[4] ? match[4].split(".") : [],
  };
}

const COMPARATOR_RE = /^(>=|<=|>|<|=)?(\S+)$/;

/** Parses "op version" comparators separated by spaces; null when malformed. */
function parseSemverRange(range: string): { op: string; version: SemVer }[] | null {
  const parts = range.trim().split(/\s+/);
  if (parts.length === 0 || parts.length > 4 || parts[0] === "") return null;
  const out: { op: string; version: SemVer }[] = [];
  for (const part of parts) {
    const match = COMPARATOR_RE.exec(part);
    const version = match ? parseSemver(match[2] as string) : null;
    if (!match || !version) return null;
    out.push({ op: match[1] ?? "=", version });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Configuration schema subset (JSON Schema 2020-12)

const localized = z.union([
  z.string().max(512),
  z.partialRecord(z.enum(["en", "zh-CN"]), z.string().max(512)),
]);
export type ExtensionText = z.infer<typeof localized>;

/** Whether a pattern compiles in JavaScript and avoids what PCRE reads differently. */
function portablePattern(pattern: string): boolean {
  if (pattern.length > 512 || /\(\?<[=!]|\\[1-9]|\\k</.test(pattern)) return false;
  try {
    new RegExp(pattern, "u");
    return true;
  } catch {
    return false;
  }
}

const annotations = {
  title: localized.optional(),
  description: localized.optional(),
};

const stringProperty = z.strictObject({
  type: z.literal("string"),
  ...annotations,
  default: z.string().max(4096).optional(),
  enum: z.array(z.string().max(256)).min(1).max(64).optional(),
  minLength: z.number().int().min(0).max(4096).optional(),
  maxLength: z.number().int().min(0).max(4096).optional(),
  pattern: z.string().refine(portablePattern, "unsupported pattern").optional(),
  format: z.enum(["uri", "hostname"]).optional(),
  "x-secret": z.boolean().optional(),
});
const numberProperty = z.strictObject({
  type: z.enum(["integer", "number"]),
  ...annotations,
  default: z.number().optional(),
  enum: z.array(z.number()).min(1).max(64).optional(),
  minimum: z.number().optional(),
  maximum: z.number().optional(),
});
const booleanProperty = z.strictObject({
  type: z.literal("boolean"),
  ...annotations,
  default: z.boolean().optional(),
});
const itemSchema = z.union([
  stringProperty.omit({ title: true, description: true, default: true, "x-secret": true }),
  numberProperty.omit({ title: true, description: true, default: true }).extend({
    type: z.literal("integer"),
  }),
]);
const arrayProperty = z.strictObject({
  type: z.literal("array"),
  ...annotations,
  items: itemSchema,
  default: z
    .array(z.union([z.string(), z.number()]))
    .max(256)
    .optional(),
  maxItems: z.number().int().min(0).max(256).optional(),
  uniqueItems: z.boolean().optional(),
});
const extensionConfigProperty = z.union([
  stringProperty,
  numberProperty,
  booleanProperty,
  arrayProperty,
]);
export type ExtensionConfigProperty = z.infer<typeof extensionConfigProperty>;

const extensionConfigSchema = z
  .strictObject({
    $schema: z.string().optional(),
    type: z.literal("object"),
    ...annotations,
    properties: z
      .record(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/), extensionConfigProperty)
      .default({})
      .refine((value) => Object.keys(value).length <= 64, "too many properties"),
    required: z.array(z.string()).max(64).optional(),
    additionalProperties: z.literal(false).optional(),
  })
  .superRefine((schema, ctx) => {
    for (const name of schema.required ?? []) {
      if (!Object.hasOwn(schema.properties, name)) {
        ctx.addIssue({ code: "custom", path: ["required"], message: `unknown property ${name}` });
      }
    }
    for (const [name, property] of Object.entries(schema.properties)) {
      if (property.default === undefined) continue;
      const errors = validateValue(property, property.default, [name]);
      if (errors.length > 0) {
        ctx.addIssue({
          code: "custom",
          path: ["properties", name, "default"],
          message: "invalid default",
        });
      }
    }
  });
export type ExtensionConfigSchema = z.infer<typeof extensionConfigSchema>;

export interface ExtensionConfigIssue {
  path: string[];
  /** required | type | enum | min | max | pattern | format | unknown | unique */
  code: string;
}

const HOSTNAME_RE =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

function validateScalar(
  property: z.infer<typeof itemSchema> | ExtensionConfigProperty,
  value: unknown,
  path: string[],
): ExtensionConfigIssue[] {
  const issue = (code: string) => [{ path, code }];
  switch (property.type) {
    case "string": {
      if (typeof value !== "string") return issue("type");
      if (property.enum && !property.enum.includes(value)) return issue("enum");
      if (property.minLength !== undefined && [...value].length < property.minLength)
        return issue("min");
      if ([...value].length > (property.maxLength ?? 4096)) return issue("max");
      if (property.pattern && !new RegExp(property.pattern, "u").test(value))
        return issue("pattern");
      if (property.format === "hostname" && !HOSTNAME_RE.test(value)) return issue("format");
      if (property.format === "uri" && !URL.canParse(value)) return issue("format");
      return [];
    }
    case "integer":
    case "number": {
      if (typeof value !== "number" || !Number.isFinite(value)) return issue("type");
      if (property.type === "integer" && !Number.isInteger(value)) return issue("type");
      if (property.enum && !property.enum.includes(value)) return issue("enum");
      if (property.minimum !== undefined && value < property.minimum) return issue("min");
      if (property.maximum !== undefined && value > property.maximum) return issue("max");
      return [];
    }
    case "boolean":
      return typeof value === "boolean" ? [] : issue("type");
    default:
      return issue("type");
  }
}

function validateValue(
  property: ExtensionConfigProperty,
  value: unknown,
  path: string[],
): ExtensionConfigIssue[] {
  if (property.type !== "array") return validateScalar(property, value, path);
  if (!Array.isArray(value)) return [{ path, code: "type" }];
  if (value.length > (property.maxItems ?? 256)) return [{ path, code: "max" }];
  if (property.uniqueItems && new Set(value).size !== value.length)
    return [{ path, code: "unique" }];
  return value.flatMap((item, index) =>
    validateScalar(property.items, item, [...path, String(index)]),
  );
}

/**
 * Validates a configuration object against a schema and fills in defaults.
 * Unknown keys are rejected; a missing schema accepts only `{}`.
 */
export function applyExtensionConfig(
  schema: ExtensionConfigSchema | undefined,
  input: unknown,
): { ok: true; value: Record<string, unknown> } | { ok: false; issues: ExtensionConfigIssue[] } {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return { ok: false, issues: [{ path: [], code: "type" }] };
  }
  const properties = schema?.properties ?? {};
  const issues: ExtensionConfigIssue[] = [];
  const value: Record<string, unknown> = {};
  for (const key of Object.keys(input)) {
    if (!Object.hasOwn(properties, key)) issues.push({ path: [key], code: "unknown" });
  }
  for (const [name, property] of Object.entries(properties)) {
    const given = (input as Record<string, unknown>)[name];
    if (given === undefined || given === null) {
      if (property.default !== undefined) value[name] = property.default;
      else if (schema?.required?.includes(name)) issues.push({ path: [name], code: "required" });
      continue;
    }
    const errors = validateValue(property, given, [name]);
    if (errors.length > 0) issues.push(...errors);
    else value[name] = given;
  }
  return issues.length > 0 ? { ok: false, issues } : { ok: true, value };
}

/** The configuration with `x-secret` strings replaced by a mask (non-empty) for display. */
export const EXTENSION_SECRET_MASK = "••••••";
export function maskExtensionConfig(
  schema: ExtensionConfigSchema | undefined,
  value: Record<string, unknown>,
): Record<string, unknown> {
  const out = { ...value };
  for (const [name, property] of Object.entries(schema?.properties ?? {})) {
    if (
      property.type === "string" &&
      property["x-secret"] &&
      typeof out[name] === "string" &&
      out[name]
    ) {
      out[name] = EXTENSION_SECRET_MASK;
    }
  }
  return out;
}

/** Keeps stored secrets where the client sent back the mask. */
export function unmaskExtensionConfig(
  schema: ExtensionConfigSchema | undefined,
  input: Record<string, unknown>,
  stored: Record<string, unknown>,
): Record<string, unknown> {
  const out = { ...input };
  for (const [name, property] of Object.entries(schema?.properties ?? {})) {
    if (property.type === "string" && property["x-secret"] && out[name] === EXTENSION_SECRET_MASK) {
      out[name] = stored[name];
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Manifest

const names = (re: RegExp, max: number) =>
  z
    .array(z.string().regex(re))
    .max(max)
    .refine((list) => new Set(list).size === list.length, "duplicate name");

const extensionSidecar = z.strictObject({
  binary: z.string().regex(EXTENSION_DATA_NAME_RE),
  args: z
    .array(z.string().refine((arg) => utf8Length(arg) <= 256, "argument too long"))
    .max(16)
    .default([]),
  env: z
    .record(
      z
        .string()
        .regex(SIDECAR_ENV_RE)
        .refine((name) => !name.startsWith("EDGEWEIR_"), "reserved variable"),
      z.string().refine((value) => utf8Length(value) <= 1024, "value too long"),
    )
    .refine((env) => Object.keys(env).length <= 16, "too many variables")
    .default({}),
  memory_mb: z.number().int().min(16).max(8192),
  tasks_max: z.number().int().min(16).max(4096).default(256),
  cpu_percent: z.number().int().min(10).max(800).optional(),
  health_path: z
    .string()
    .regex(/^\/[\x21-\x7e]{0,255}$/)
    .default("/healthz"),
  connect_timeout_ms: z.number().int().min(100).max(10000).default(1000),
  timeout_s: z.number().int().min(1).max(60).default(30),
  max_body: z.number().int().min(0).max(104857600).default(10485760),
});

const listenerPort = z
  .number()
  .int()
  .min(1024)
  .max(65535)
  .refine((port) => port !== 8443, "reserved listener port");

const extensionListener = z.strictObject({
  name: z.string().regex(SHORT_NAME_RE),
  default_port: listenerPort,
  methods: z
    .array(z.enum(["GET", "HEAD", "POST"]))
    .min(1)
    .max(3)
    .refine((methods) => new Set(methods).size === methods.length, "duplicate method"),
  max_body: z.number().int().min(0).max(65536).default(4096),
});

export const extensionManifest = z
  .strictObject({
    format: z.literal(EXTENSION_FORMAT),
    id: z
      .string()
      .regex(EXTENSION_ID_RE)
      .refine((id) => !RESERVED_IDS.has(id), "reserved id"),
    version: z.string().regex(SEMVER_RE),
    publisher: z.string().regex(EXTENSION_PUBLISHER_RE),
    name: z.strictObject({
      en: z.string().min(1).max(64),
      "zh-CN": z.string().min(1).max(64).optional(),
    }),
    description: z
      .strictObject({ en: z.string().max(512), "zh-CN": z.string().max(512).optional() })
      .optional(),
    license: z.string().max(128).optional(),
    homepage: z
      .string()
      .max(2048)
      .refine((url) => url.startsWith("https://") && URL.canParse(url), "https URL")
      .optional(),
    requires: z.strictObject({
      lua_api: z.union([z.literal(1), z.literal(2)]),
      node: z
        .string()
        .max(128)
        .refine((range) => parseSemverRange(range) !== null, "invalid range")
        .optional(),
    }),
    scope: z.enum(["site", "node"]).default("site"),
    cache_only: z
      .strictObject({
        header: z.string().regex(/^(?:sec|example)-[a-z0-9-]{1,40}-tags$/i),
        member: z.string().regex(/^[A-Za-z0-9._~-]{1,64}$/),
      })
      .optional(),
    hooks: z
      .array(z.enum(EXTENSION_HOOKS))
      .min(1)
      .refine((list) => new Set(list).size === list.length, "duplicate hook"),
    capabilities: z
      .array(z.enum(EXTENSION_CAPABILITIES))
      .default([])
      .refine((list) => new Set(list).size === list.length, "duplicate capability"),
    config: z
      .strictObject({
        global: extensionConfigSchema.optional(),
        site: extensionConfigSchema.optional(),
      })
      .default({}),
    fields: z
      .array(
        z.strictObject({
          name: z.string().regex(NAME_RE),
          type: z.enum(EXTENSION_FIELD_TYPES),
          description: localized.optional(),
        }),
      )
      .max(16)
      .default([])
      .refine((list) => new Set(list.map((f) => f.name)).size === list.length, "duplicate field"),
    log_fields: names(NAME_RE, 16).default([]),
    counters: names(NAME_RE, 32)
      .refine((list) => !list.includes("faults"), "reserved counter")
      .default([]),
    endpoints: z
      .array(
        z.strictObject({
          path: z
            .string()
            .regex(ENDPOINT_PATH_RE)
            .refine((path) => path !== "assets", "reserved path"),
          methods: z
            .array(z.enum(EXTENSION_ENDPOINT_METHODS))
            .min(1)
            .refine((list) => new Set(list).size === list.length, "duplicate method"),
          max_body: z.number().int().min(0).max(65536).optional(),
        }),
      )
      .max(8)
      .default([])
      .refine(
        (list) => new Set(list.map((e) => e.path)).size === list.length,
        "duplicate endpoint",
      ),
    listeners: z
      .array(extensionListener)
      .max(2)
      .refine(
        (list) => new Set(list.map((listener) => listener.name)).size === list.length,
        "duplicate listener",
      )
      .optional(),
    shared_dicts: z
      .array(
        z.strictObject({
          name: z.string().regex(SHORT_NAME_RE),
          size_kb: z.number().int().min(16).max(16384),
        }),
      )
      .max(4)
      .default([])
      .refine((list) => new Set(list.map((d) => d.name)).size === list.length, "duplicate dict")
      .refine((list) => list.reduce((sum, d) => sum + d.size_kb, 0) <= 32768, "too large"),
    /** Lua API 2: a console-generated 32-byte secret (ew.secret()). */
    secret: z.boolean().optional(),
    /** Lua API 2: a native helper process run by the node agent. */
    sidecar: extensionSidecar.optional(),
    /** Lua API 2: per-site data items uploaded through the console. */
    data: z
      .strictObject({
        max_bytes: z.number().int().min(1).max(EXTENSION_DATA_LIMITS.maxBytes),
        max_items: z.number().int().min(1).max(EXTENSION_DATA_LIMITS.maxItems),
        max_total_bytes: z.number().int().min(1).max(EXTENSION_DATA_LIMITS.maxTotalBytes),
      })
      .optional(),
  })
  .superRefine((manifest, ctx) => {
    const guarded = manifest.capabilities.includes("cache_only");
    if (
      guarded !== !!manifest.cache_only ||
      guarded !== manifest.hooks.includes("cache_check") ||
      (guarded &&
        (manifest.scope !== "site" ||
          manifest.requires.lua_api !== 2 ||
          manifest.capabilities.some((c) => c !== "cache_only" && c !== "response_headers") ||
          manifest.hooks.some(
            (h) => !["cache_check", "header_filter", "endpoint", "log"].includes(h),
          )))
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["cache_only"],
        message: "invalid local cache constraint",
      });
    }
    if (manifest.scope === "site") {
      if (manifest.hooks.includes("listen")) {
        ctx.addIssue({ code: "custom", path: ["hooks"], message: "listen needs node scope" });
      }
      if (manifest.listeners !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["listeners"],
          message: "listeners need node scope",
        });
      }
    } else {
      if (manifest.requires.lua_api !== 2) {
        ctx.addIssue({ code: "custom", path: ["scope"], message: "node scope needs lua_api 2" });
      }
      if (manifest.hooks.some((hook) => !NODE_HOOKS.has(hook))) {
        ctx.addIssue({ code: "custom", path: ["hooks"], message: "hook needs site scope" });
      }
      if (manifest.capabilities.some((capability) => !NODE_CAPABILITIES.has(capability))) {
        ctx.addIssue({
          code: "custom",
          path: ["capabilities"],
          message: "capability needs site scope",
        });
      }
      if (manifest.config.site !== undefined) {
        ctx.addIssue({ code: "custom", path: ["config", "site"], message: "site scope only" });
      }
      for (const member of ["fields", "endpoints"] as const) {
        if (manifest[member].length > 0) {
          ctx.addIssue({ code: "custom", path: [member], message: "site scope only" });
        }
      }
      for (const member of ["sidecar", "data"] as const) {
        if (manifest[member] !== undefined) {
          ctx.addIssue({ code: "custom", path: [member], message: "site scope only" });
        }
      }
      if (manifest.hooks.includes("listen") !== (manifest.listeners?.length ?? 0) > 0) {
        ctx.addIssue({
          code: "custom",
          path: ["listeners"],
          message: "listen hook and listeners go together",
        });
      }
    }
    const limits = API_LIMITS[manifest.requires.lua_api];
    if (manifest.capabilities.includes("early_hints") && manifest.requires.lua_api < 2) {
      ctx.addIssue({
        code: "custom",
        path: ["capabilities"],
        message: "early_hints needs lua_api 2",
      });
    }
    for (const member of ["secret", "sidecar", "data"] as const) {
      if (manifest[member] !== undefined && manifest.requires.lua_api < 2) {
        ctx.addIssue({ code: "custom", path: [member], message: `${member} needs lua_api 2` });
      }
    }
    if ((manifest.sidecar !== undefined) !== manifest.capabilities.includes("sidecar")) {
      ctx.addIssue({
        code: "custom",
        path: ["sidecar"],
        message: "sidecar and the capability sidecar go together",
      });
    }
    if (manifest.data !== undefined && manifest.sidecar === undefined) {
      ctx.addIssue({ code: "custom", path: ["data"], message: "data needs sidecar" });
    }
    if (manifest.log_fields.length > limits.logFields) {
      ctx.addIssue({ code: "custom", path: ["log_fields"], message: "too many log fields" });
    }
    if (manifest.counters.length > limits.counters) {
      ctx.addIssue({ code: "custom", path: ["counters"], message: "too many counters" });
    }
    if (manifest.hooks.includes("body_filter") && !manifest.capabilities.includes("body_rewrite")) {
      ctx.addIssue({ code: "custom", path: ["hooks"], message: "body_filter needs body_rewrite" });
    }
    if (manifest.hooks.includes("endpoint") !== manifest.endpoints.length > 0) {
      ctx.addIssue({
        code: "custom",
        path: ["endpoints"],
        message: "endpoint hook and endpoints go together",
      });
    }
  });
export type ExtensionManifest = z.infer<typeof extensionManifest>;

/** Required together; a node version or extensions-v2 alone never implies node scope. */
export function extensionRequiredFeatures(manifest: ExtensionManifest): string[] {
  return [
    EXTENSIONS_FEATURE,
    ...(manifest.requires.lua_api === 2 ? [EXTENSIONS_V2_FEATURE] : []),
    ...(manifest.scope === "node" ? [EXTENSIONS_NODE_FEATURE] : []),
    ...(manifest.cache_only ? [EXTENSIONS_CACHE_ONLY_FEATURE] : []),
    ...(manifest.capabilities.includes("early_hints") ? [EXTENSIONS_EARLY_HINTS_FEATURE] : []),
  ];
}

const IPV4_MAPPED_CIDR = parseCidr("::ffff:0:0/96") as Cidr;

const listenerAddress = z.string().transform((value, ctx) => {
  const ip = parseIp(value);
  if (!ip || cidrContains(IPV4_MAPPED_CIDR, ip)) {
    ctx.addIssue({ code: "custom", message: "not an unmapped IP address" });
    return z.NEVER;
  }
  return formatIp(ip);
});

const listenerCidr = z.string().transform((value, ctx) => {
  const ip = parseIp(value.split("/")[0] ?? "");
  const cidr = ip && !cidrContains(IPV4_MAPPED_CIDR, ip) ? normalizeCidr(value) : null;
  if (!cidr) {
    ctx.addIssue({ code: "custom", message: "not an unmapped IP address or CIDR range" });
    return z.NEVER;
  }
  return cidr;
});

const nodeSettings = z.strictObject({
  listeners: z
    .record(
      z.string().regex(SHORT_NAME_RE),
      z
        .strictObject({
          port: listenerPort,
          bind: listenerAddress.default("0.0.0.0"),
          allow: z
            .array(listenerCidr)
            .min(1)
            .max(64)
            .transform((cidrs) => [...new Set(cidrs)].sort()),
        })
        .nullable(),
    )
    .refine((listeners) => Object.keys(listeners).length <= 2, "too many listeners")
    .default({}),
  clusterIds: z
    .array(uuid)
    .max(256)
    .refine((ids) => new Set(ids).size === ids.length, "duplicate cluster")
    .transform((ids) => [...ids].sort())
    .nullable()
    .optional(),
});
export type ExtensionNodeSettings = z.infer<typeof nodeSettings>;

/**
 * Reserved ports cover every selected cluster's edge ports,
 * layer-4 pools/apps, internal services and other enabled extension listeners.
 */
export function extensionNodeSettings(
  manifest: ExtensionManifest,
  reservedPorts: readonly { start: number; end: number }[],
) {
  return nodeSettings.superRefine((settings, ctx) => {
    if (manifest.scope !== "node") {
      ctx.addIssue({ code: "custom", path: [], message: "node settings need node scope" });
      return;
    }
    const declared = new Set(manifest.listeners?.map((listener) => listener.name));
    const ports = new Set<number>();
    for (const [name, listener] of Object.entries(settings.listeners)) {
      if (!declared.has(name)) {
        ctx.addIssue({
          code: "custom",
          path: ["listeners", name],
          message: "unknown listener",
        });
      }
      if (listener === null) continue;
      if (
        ports.has(listener.port) ||
        reservedPorts.some((range) => range.start <= listener.port && listener.port <= range.end)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["listeners", name, "port"],
          message: "listener port conflict",
        });
      }
      ports.add(listener.port);
    }
  });
}

// ---------------------------------------------------------------------------
// API

const extensionId = z.string().regex(EXTENSION_ID_RE);
const version = z.string().regex(SEMVER_RE);
const extensionFailureMode = z.enum(["open", "closed"]);
const configObject = z.record(z.string(), z.unknown());

const packageInput = z.object({
  /** The .ewx bytes, base64 (a package with a sidecar may be up to 64 MiB). */
  package: z
    .string()
    .min(1)
    .max(Math.ceil((EXTENSION_SIDECAR_LIMITS.archiveBytes * 4) / 3) + 4),
  /** The .ewx.sig JWS (compact serialization). */
  signature: z.string().trim().min(1).max(4096),
});

const extensionKeyView = z.object({
  kid: z.string(),
  publisher: z.string(),
  /** OKP / Ed25519 JWK of the public key. */
  jwk: z.object({ kty: z.literal("OKP"), crv: z.literal("Ed25519"), x: z.string() }),
  label: z.string(),
  createdAt: isoDateTime,
  /** Versions signed by the key. */
  versions: z.number().int(),
});

const verifiedPackage = z.object({
  manifest: extensionManifest,
  sha256: z.string(),
  size: z.number().int(),
  key: z.object({ kid: z.string(), publisher: z.string(), label: z.string() }),
  /** Installed active version of the same id, if any. */
  installedVersion: z.string().nullable(),
  /** Whether the version is already stored. */
  stored: z.boolean(),
});

const extensionVersionView = z.object({
  version: z.string(),
  sha256: z.string(),
  size: z.number().int(),
  kid: z.string(),
  uploadedAt: isoDateTime,
  active: z.boolean(),
});

const nodeExtensionState = z.object({
  nodeId: uuid,
  nodeName: z.string(),
  clusterId: uuid,
  /** loaded | failed | incompatible | disabled | pending (not reported yet) | unsupported (no extensions-v1) */
  state: z.string(),
  version: z.string(),
  message: z.string(),
  faults: z.number().int(),
  trips: z.number().int(),
  /** Extra state: `sidecar`; `listeners` requires extensions-node-v1. */
  details: z.record(z.string(), z.unknown()),
});

const extensionSummary = z.object({
  id: z.string(),
  scope: z.enum(["site", "node"]),
  version: z.string(),
  publisher: z.string(),
  name: extensionManifest.shape.name,
  enabled: z.boolean(),
  failureMode: extensionFailureMode,
  sites: z.number().int(),
  /** Nodes that report the active version loaded, and nodes with a problem. */
  nodesLoaded: z.number().int(),
  nodesFailing: z.number().int(),
  installedAt: isoDateTime,
  updatedAt: isoDateTime,
});

const extensionDetail = extensionSummary.extend({
  manifest: extensionManifest,
  sha256: z.string(),
  /** Global configuration; `x-secret` values masked. */
  config: configObject,
  versions: z.array(extensionVersionView),
  siteList: z.array(z.object({ id: uuid, name: z.string(), config: configObject })),
  nodes: z.array(nodeExtensionState),
  /** Rules that read the extension's fields (uninstall is refused while any exist). */
  ruleReferences: z.number().int(),
  /** Version of the console-generated secret (manifest `secret: true`); 0: none. */
  secretVersion: z.number().int(),
});

const siteExtensionView = z.object({
  id: z.string(),
  name: extensionManifest.shape.name,
  version: z.string(),
  /** Extension enabled globally. */
  installedEnabled: z.boolean(),
  protection: z
    .object({
      ready: z.boolean(),
      applied: z.number(),
      total: z.number(),
      revision: z.number(),
      reason: z.string().nullable(),
    })
    .optional(),
  enabled: z.boolean(),
  /** Site configuration (masked) and its schema. */
  config: configObject,
  schema: extensionConfigSchema.nullable(),
  capabilities: z.array(z.enum(EXTENSION_CAPABILITIES)),
  updatedAt: isoDateTime.nullable(),
  /** The active manifest's `data` limits; null: the extension takes no site data. */
  dataLimits: z
    .object({
      maxBytes: z.number().int(),
      maxItems: z.number().int(),
      maxTotalBytes: z.number().int(),
    })
    .nullable(),
});

const siteDataItem = z.object({
  name: z.string(),
  /** Lowercase hex SHA-256 of the content. */
  sha256: z.string(),
  size: z.number().int(),
  updatedAt: isoDateTime,
});

const siteDataName = z.string().regex(EXTENSION_DATA_NAME_RE);

const settingsView = z.object({ disabled: z.boolean() });
const nodeSettingsInput = z.strictObject({ id: extensionId, settings: nodeSettings });
const nodeSettingsView = z.object({
  id: extensionId,
  settings: nodeSettings,
  targetClusterIds: z.array(uuid),
});

const tags = ["extensions"];

export const extensionsContract = {
  list: oc.route({ method: "GET", path: "/extensions", tags }).output(z.array(extensionSummary)),
  get: oc
    .route({ method: "GET", path: "/extensions/{id}", tags })
    .input(z.object({ id: extensionId }))
    .output(extensionDetail),
  /** Checks a package and its signature without storing anything. */
  verify: oc
    .route({ method: "POST", path: "/extensions/verify", tags })
    .input(packageInput)
    .output(verifiedPackage),
  /** Installs a new extension (disabled) or stores a version and makes it active. */
  install: oc
    .route({ method: "POST", path: "/extensions", tags, successStatus: 201 })
    .input(packageInput)
    .output(extensionDetail),
  /** Makes another stored version active (upgrade or rollback). */
  activate: oc
    .route({ method: "POST", path: "/extensions/{id}/activate", tags })
    .input(z.object({ id: extensionId, version }))
    .output(extensionDetail),
  deleteVersion: oc
    .route({ method: "DELETE", path: "/extensions/{id}/versions/{version}", tags })
    .input(z.object({ id: extensionId, version }))
    .output(extensionDetail),
  update: oc
    .route({ method: "PATCH", path: "/extensions/{id}", tags })
    .input(
      z.object({
        id: extensionId,
        enabled: z.boolean().optional(),
        failureMode: extensionFailureMode.optional(),
        config: configObject.optional(),
      }),
    )
    .output(extensionDetail),
  uninstall: oc
    .route({ method: "DELETE", path: "/extensions/{id}", tags })
    .input(z.object({ id: extensionId }))
    .output(z.object({ ok: z.literal(true) })),
  settings: oc
    .route({ method: "GET", path: "/extensions/settings", tags })
    .output(settingsView.extend({ cacheOnly: z.literal(true) })),
  updateSettings: oc
    .route({ method: "PUT", path: "/extensions/settings", tags })
    .input(settingsView)
    .output(settingsView),
  nodeSettings: oc
    .route({ method: "GET", path: "/extensions/{id}/node-settings", tags })
    .input(z.strictObject({ id: extensionId }))
    .output(nodeSettingsView),
  updateNodeSettings: oc
    .route({ method: "PUT", path: "/extensions/{id}/node-settings", tags })
    .input(nodeSettingsInput)
    .output(nodeSettingsView),
  checkNodeSettings: oc
    .route({ method: "POST", path: "/extensions/{id}/node-settings/check", tags })
    .input(nodeSettingsInput)
    .output(nodeSettingsView),
  /** Extensions of a site: every installed one, with the site's state. */
  forSite: oc
    .route({ method: "GET", path: "/sites/{siteId}/extensions", tags })
    .input(z.object({ siteId: uuid }))
    .output(z.array(siteExtensionView)),
  siteStats: oc
    .route({ method: "GET", path: "/sites/{siteId}/extensions/{id}/stats", tags })
    .input(z.object({ siteId: uuid, id: extensionManifest.shape.id, range: z.enum(["24h", "7d"]) }))
    .output(
      z.object({
        from: isoDateTime,
        to: isoDateTime,
        totals: z.record(z.string().refine(isExtensionCounter), z.int().positive()),
      }),
    ),
  /** Makes a new current secret and keeps the old one as previous (manifest `secret: true`). */
  rotateSecret: oc
    .route({ method: "POST", path: "/extensions/{id}/rotate-secret", tags })
    .input(z.object({ id: extensionId }))
    .output(extensionDetail),
  /** The site's data items of an extension (manifest `data`). */
  listSiteData: oc
    .route({ method: "GET", path: "/sites/{siteId}/extensions/{id}/data", tags })
    .input(z.object({ siteId: uuid, id: extensionId }))
    .output(z.array(siteDataItem)),
  /** Creates or replaces a data item; limits from the active manifest's `data`. */
  putSiteData: oc
    .route({ method: "PUT", path: "/sites/{siteId}/extensions/{id}/data/{name}", tags })
    .input(
      z.object({
        siteId: uuid,
        id: extensionId,
        name: siteDataName,
        /** The item's bytes, base64. */
        content: z
          .string()
          .max(Math.ceil((EXTENSION_DATA_LIMITS.maxBytes * 4) / 3) + 4)
          .regex(/^[A-Za-z0-9+/]*={0,2}$/)
          .refine((value) => value.length % 4 === 0, "not base64"),
      }),
    )
    .output(siteDataItem),
  deleteSiteData: oc
    .route({ method: "DELETE", path: "/sites/{siteId}/extensions/{id}/data/{name}", tags })
    .input(z.object({ siteId: uuid, id: extensionId, name: siteDataName }))
    .output(z.object({ ok: z.literal(true) })),
  updateSite: oc
    .route({ method: "PUT", path: "/sites/{siteId}/extensions/{id}", tags })
    .input(
      z.object({
        siteId: uuid,
        id: extensionId,
        enabled: z.boolean(),
        config: configObject.default({}),
      }),
    )
    .output(siteExtensionView),
};

export const extensionKeysContract = {
  list: oc
    .route({ method: "GET", path: "/extension-keys", tags })
    .output(z.array(extensionKeyView)),
  add: oc
    .route({ method: "POST", path: "/extension-keys", tags, successStatus: 201 })
    .input(
      z.object({
        publisher: z.string().trim().toLowerCase().regex(EXTENSION_PUBLISHER_RE),
        /** The public key as JWK JSON, or the bare base64url "x". */
        key: z.string().trim().min(1).max(1024),
        label: z.string().trim().max(64).default(""),
      }),
    )
    .output(extensionKeyView),
  remove: oc
    .route({ method: "DELETE", path: "/extension-keys/{kid}", tags })
    .input(z.object({ kid: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }))
    .output(z.object({ ok: z.literal(true) })),
};

export type ExtensionSummary = z.infer<typeof extensionSummary>;
export type ExtensionDetail = z.infer<typeof extensionDetail>;
export type ExtensionKeyView = z.infer<typeof extensionKeyView>;
export type VerifiedExtensionPackage = z.infer<typeof verifiedPackage>;
export type SiteExtensionView = z.infer<typeof siteExtensionView>;
export type NodeExtensionState = z.infer<typeof nodeExtensionState>;
export type ExtensionSiteDataItem = z.infer<typeof siteDataItem>;
export type ExtensionNodeSettingsView = z.infer<typeof nodeSettingsView>;
