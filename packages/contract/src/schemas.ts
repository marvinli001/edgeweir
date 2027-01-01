import {
  cacheConditionExpression,
  MAX_HOST_HEADER_LENGTH,
  parseExpression,
  RULES_BODY_LIMIT,
  type StructuredCacheCondition,
  structuredCacheCondition,
} from "@edgeweir/rule-engine";
import * as z from "zod";
import {
  CONSOLE_URL_WARNINGS,
  nodeChannelOrigin,
  normalizeCidr,
  parseIp,
  parseUrl,
} from "./addresses";
import { siteDomains } from "./domains";
import { addExpressionIssue } from "./expressions";
import { MAX_SITE_TAGS, queryList, siteTagNames, siteTagRef } from "./site-tags";
import { streamPolicies } from "./stream-policies";

const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const HOSTNAME_RE = new RegExp(`^(?:${LABEL}\\.)*${LABEL}$`);

/** A host name, optionally prefixed with "*." for a wildcard. Normalised to lowercase. */
export const domainName = z
  .string()
  .trim()
  .toLowerCase()
  .max(253)
  .refine((value) => {
    const host = value.startsWith("*.") ? value.slice(2) : value;
    return host.includes(".") || host === "localhost" ? HOSTNAME_RE.test(host) : false;
  }, "invalid domain name");

/**
 * A last label that resolvers (inet_aton) read as a number, as in "127.1",
 * "0x7f000001" or "2130706433": such names are ambiguous IP literals, and no
 * real top-level domain is numeric.
 */
const NUMERIC_LABEL_RE = /(?:^|\.)(?:[0-9]+|0x[0-9a-f]*)$/i;

/**
 * Origin address: host name or IPv4/IPv6 literal (without port or brackets).
 * Special-purpose IP literals are refused by the service unless the platform
 * allows them (see addresses.ts).
 */
export const originAddress = z
  .string()
  .trim()
  .min(1)
  .max(253)
  .refine(
    (value) =>
      parseIp(value) !== null ||
      (HOSTNAME_RE.test(value.toLowerCase()) && !NUMERIC_LABEL_RE.test(value)),
    "invalid origin address",
  );

/** An IPv4 or IPv6 CIDR (a bare address is a single host), normalized ("10.1.2.3/8" → "10.0.0.0/8"). */
export const cidr = z
  .string()
  .trim()
  .max(64)
  .transform((value, ctx) => {
    const normalized = normalizeCidr(value);
    if (normalized === null) {
      ctx.addIssue({ code: "custom", message: "invalid CIDR", input: value });
      return z.NEVER;
    }
    return normalized;
  });

export const port = z.number().int().min(1).max(65535);
export const uuid = z.uuid();
export const isoDateTime = z.iso.datetime({ offset: true });

export const pathPrefix = z
  .string()
  .trim()
  .startsWith("/")
  .max(1024)
  .refine((value) => !/\s/.test(value), "path prefix must not contain whitespace");

export const extension = z
  .string()
  .trim()
  .toLowerCase()
  .transform((value) => value.replace(/^\./, ""))
  .pipe(z.string().regex(/^[a-z0-9]{1,16}$/, "invalid file extension"));

/** An exact URI path, e.g. "/index.html". */
const exactPath = pathPrefix;

/** Host name used as TLS SNI or Host override; empty means derived. */
export const optionalHostname = z
  .string()
  .trim()
  .toLowerCase()
  .max(253)
  .refine((value) => value === "" || HOSTNAME_RE.test(value), "invalid host name");

/** A host name without wildcard or port (purge by host). Normalised to lowercase. */
export const hostName = domainName.refine(
  (value) => !value.startsWith("*."),
  "wildcards are not allowed",
);

/** RFC 7230 token, used for header and cookie names in cache keys. */
const TOKEN_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,64}$/;

const headerName = z
  .string()
  .trim()
  .toLowerCase()
  .regex(TOKEN_RE, "invalid header name")
  .refine(
    (value) => !["cookie", "host"].includes(value),
    "use the cookie and host options instead",
  );

const cookieName = z.string().trim().regex(TOKEN_RE, "invalid cookie name");

const queryParamName = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .refine((value) => !/[\s&=#]/.test(value), "invalid query parameter name");

const originScheme = z.enum(["http", "https"]);
/** HTTP version of a site's requests to its origins. */
const originProtocol = z.enum(["http1", "http2"]);
const loadBalancePolicy = z.enum(["weighted_random", "round_robin", "consistent_hash"]);
const cacheAction = z.enum(["cache", "bypass"]);
const originCacheControl = z.enum(["override", "respect"]);
const applyState = z.enum(["applying", "applied", "failed"]);

/** S3-compatible object storage: requests are signed with AWS Signature V4. */
const s3Input = z.object({
  region: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "invalid region"),
  /** Path-style bucket; leave empty when the origin address names the bucket. */
  bucket: z
    .string()
    .trim()
    .regex(/^([a-z0-9][a-z0-9.-]{1,61}[a-z0-9])?$/, "invalid bucket name")
    .default(""),
  accessKeyId: z.string().trim().min(1).max(128),
  /** Write-only. Omit to keep the stored secret of the same access key. */
  secretAccessKey: z.string().min(1).max(256).optional(),
});

export const OBS_REGIONS = [
  "cn-north-4",
  "cn-east-3",
  "cn-south-1",
  "cn-north-1",
  "cn-east-2",
  "cn-southwest-2",
  "ap-southeast-1",
  "ap-southeast-3",
] as const;
export const obsHost = (bucket: string, region: string) =>
  bucket + ".obs." + region + ".myhuaweicloud.com";
const objectKey = z
  .string()
  .max(512)
  .refine(
    (s) =>
      !/[\\\p{Cc}]/u.test(s) &&
      new TextEncoder().encode(s).length <= 512 &&
      !s.startsWith("/") &&
      !s.split("/").some((p) => p === "." || p === "..") &&
      !s.includes("//"),
  );
const obsTarget = z.strictObject({
  bucket: z.string().regex(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/),
  region: z.enum(OBS_REGIONS),
  prefix: objectKey.refine((s) => !s || s.endsWith("/")).default(""),
  defaultObject: objectKey.default(""),
});
const obsClear = z.strictObject({ credentialsAction: z.literal("clear"), originId: uuid });
const obsInput = z.discriminatedUnion("credentialsAction", [
  obsTarget.extend({
    credentialsAction: z.literal("keep"),
    originId: uuid,
    credentialVersion: z.number().int().positive(),
  }),
  obsTarget.extend({
    credentialsAction: z.literal("replace"),
    originId: uuid.optional(),
    credentialVersion: z.number().int().positive().optional(),
    accessKeyId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
    secretAccessKey: z.string().regex(/^[!-~]{1,256}$/),
    securityToken: z
      .string()
      .regex(/^[!-~]{1,4096}$/)
      .optional(),
  }),
  obsClear,
]);
const originFields = z.object({
  address: originAddress,
  /** Defaults to the scheme's port: 80 for HTTP, 443 for HTTPS. */
  port: port.optional(),
  scheme: originScheme.default("http"),
  weight: z.number().int().min(1).max(100).default(1),
  backup: z.boolean().default(false),
  /**
   * Host header sent to the origin; empty keeps the request's. A host name or IP literal with an
   * optional port (IPv6 in brackets with a port), as nodes accept it; others are refused with
   * ORIGIN_HOST_HEADER_INVALID. Saved values are not re-checked when read.
   */
  hostHeader: z.string().trim().max(MAX_HOST_HEADER_LENGTH).default(""),
  /** TLS server name for HTTPS origins; empty derives it from the Host or address. */
  sni: optionalHostname.default(""),
  kind: z.enum(["obs", "s3", "http"]).optional(),
  obs: obsInput.optional(),
  s3: s3Input.nullable().default(null),
  /**
   * Origin group inside the site, [a-z0-9_-]{1,32}; empty is the default
   * group. Only origin rules send traffic to the other groups.
   */
  group: z
    .string()
    .regex(/^[a-z0-9_-]{0,32}$/, "invalid origin group")
    .default(""),
  /**
   * PROXY protocol version sent at the start of every connection to the
   * origin (feature origin-proxy-protocol-v1), before TLS; 0 sends none. Not
   * for S3 origins (ORIGIN_PROXY_PROTOCOL_S3).
   */
  proxyProtocolVersion: z.number().int().min(0).max(2).default(0),
});

export const originInput = originFields
  .refine(
    (o) => {
      const obs = o.obs;
      if (!obs || obs.credentialsAction === "clear")
        return o.kind !== "obs" && (!o.kind || (o.kind === "s3") === !!o.s3);
      return (
        o.kind === "obs" &&
        !o.s3 &&
        !o.proxyProtocolVersion &&
        !o.hostHeader &&
        !o.sni &&
        o.scheme === "https" &&
        (o.port ?? 443) === 443 &&
        o.address === obsHost(obs.bucket, obs.region)
      );
    },
    { message: "Invalid OBS endpoint or signing mode" },
  )
  .transform((origin) => ({
    ...origin,
    port: origin.port ?? (origin.scheme === "https" ? 443 : 80),
  }));

/** A site's origins: 1 to 32, at least one of them in the default group. */
const siteOrigins = z
  .array(originInput)
  .min(1)
  .max(32)
  .refine((origins) => origins.some((origin) => origin.group === ""), {
    message: "at least one origin must be in the default group",
  });

const MAX_TTL = 365 * 24 * 3600;
const MAX_STALE = 30 * 24 * 3600;
/** Longest cache rule condition (characters). */
export const CACHE_EXPRESSION_MAX_LENGTH = 16384;

const sameSet = (a: string[], b: string[]) =>
  [...new Set(a)].sort().join("\u0000") === [...new Set(b)].sort().join("\u0000");
const sameStructured = (a: StructuredCacheCondition, b: StructuredCacheCondition) =>
  a.pathPrefixes.length === b.pathPrefixes.length &&
  a.pathPrefixes.every((prefix, i) => prefix === b.pathPrefixes[i]) &&
  sameSet(a.paths, b.paths) &&
  sameSet(a.extensions, b.extensions);

/**
 * The request condition a cache rule is stored with: its expression, or the
 * expression of its structured lists when it has none.
 */
export function cacheRuleExpression(rule: {
  expression: string;
  pathPrefixes: string[];
  paths: string[];
  extensions: string[];
}): string {
  return rule.expression || cacheConditionExpression(rule);
}

export const cacheRuleInput = z
  .object({
    /**
     * Rules apply in ascending priority, unique within a site. Omitted: the
     * rule's position in the list, (index + 1) × 10.
     */
    priority: z.number().int().min(0).max(10000).optional(),
    /**
     * The request condition (phase cache, at most 16384 characters), evaluated
     * on the client's original request. Empty: the structured lists below are
     * the condition (stored as cacheConditionExpression of them, which may be
     * longer). With an expression the lists are empty or equal to the
     * expression's structured form (as sites.get returns them).
     */
    expression: z.string().max(CACHE_EXPRESSION_MAX_LENGTH).default(""),
    pathPrefixes: z.array(pathPrefix).max(32).default([]),
    paths: z.array(exactPath).max(32).default([]),
    extensions: z.array(extension).max(64).default([]),
    /** Response status codes; empty matches any status the rule may cache. */
    statusCodes: z.array(z.number().int().min(100).max(599)).max(16).default([]),
    /** Response size bounds in bytes; 0 means unbounded. */
    minSizeBytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
    maxSizeBytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
    action: cacheAction.default("cache"),
    edgeTtlSeconds: z.number().int().min(0).max(MAX_TTL).default(3600),
    /** Respect by default: override also caches private and no-store responses. */
    originCacheControl: originCacheControl.default("respect"),
    staleWhileRevalidateSeconds: z.number().int().min(0).max(MAX_STALE).default(0),
    staleIfErrorSeconds: z.number().int().min(0).max(MAX_STALE).default(0),
    /**
     * Cache responses to requests that carry an Authorization header. Off, such
     * requests bypass the cache (RFC 9111 section 3.5).
     */
    cacheAuthorized: z.boolean().default(false),
    /** Cache-Control max-age towards clients for responses this rule caches; 0 keeps the origin's. */
    browserTtlSeconds: z.number().int().min(0).max(MAX_TTL).default(0),
    /**
     * Cache responses that carry Set-Cookie (site-content-v1). Only the
     * response fetched from the origin for a request carries the cookies;
     * cache hits, stale and updating responses never do.
     */
    cacheSetCookie: z.boolean().default(false),
  })
  .refine((r) => r.maxSizeBytes === 0 || r.maxSizeBytes >= r.minSizeBytes, {
    message: "maximum size must not be below the minimum size",
    path: ["maxSizeBytes"],
  })
  .superRefine((r, ctx) => {
    // The lists' own limits bound the expression built from them.
    if (r.expression === "") return;
    let structured: StructuredCacheCondition | null;
    try {
      structured = structuredCacheCondition(
        parseExpression(r.expression, "cache", { maxLength: CACHE_EXPRESSION_MAX_LENGTH }),
      );
    } catch (error) {
      addExpressionIssue(ctx, error, ["expression"]);
      return;
    }
    const lists = r.pathPrefixes.length + r.paths.length + r.extensions.length > 0;
    if (lists && !(structured && sameStructured(structured, r)))
      ctx.addIssue({
        code: "custom",
        message: "the structured condition does not match the expression",
        path: ["pathPrefixes"],
      });
  });

/** Absolute path with an optional query: 1-1024 printable ASCII bytes without spaces. */
const HEALTH_CHECK_PATH_RE = /^\/[\x21-\x7e]{0,1023}$/;
/** A grpc.health.v1 service name: 0-255 printable ASCII bytes without spaces. */
const GRPC_HEALTH_SERVICE_RE = /^[\x21-\x7e]{0,255}$/;

/**
 * Active health checks of an origin pool, run by the agent of every node
 * (feature active-health-v1). An origin goes down after unhealthyThreshold
 * failed probes in a row and comes back after healthyThreshold successful
 * ones; either check marking an origin down takes it out of rotation. The
 * settings are kept while the check is off.
 */
export const activeHealthCheck = z
  .object({
    enabled: z.boolean().default(false),
    /**
     * http: the request below in the pool's protocol. grpc (feature
     * active-health-grpc-v1): grpc.health.v1.Health/Check over HTTP/2 (TLS
     * with ALPN h2 to HTTPS origins, h2c to HTTP ones), healthy when the
     * answer is SERVING; path, method and the status range are not used.
     */
    type: z.enum(["http", "grpc"]).default("http"),
    /** grpc: the service asked about; empty asks for the server's overall health. */
    grpcService: z.string().regex(GRPC_HEALTH_SERVICE_RE, "invalid gRPC service name").default(""),
    path: z.string().regex(HEALTH_CHECK_PATH_RE, "invalid health check path").default("/"),
    method: z.enum(["GET", "HEAD"]).default("GET"),
    /** Expected response status range, inclusive. */
    expectedStatusMin: z.number().int().min(100).max(599).default(200),
    expectedStatusMax: z.number().int().min(100).max(599).default(399),
    /** Host header of the probes; empty: the origin's Host header, else its address. */
    host: optionalHostname.default(""),
    intervalSeconds: z.number().int().min(5).max(300).default(30),
    /** At most intervalSeconds. */
    timeoutSeconds: z.number().int().min(1).max(60).default(5),
    healthyThreshold: z.number().int().min(1).max(10).default(2),
    unhealthyThreshold: z.number().int().min(1).max(10).default(3),
  })
  .refine((check) => check.expectedStatusMin <= check.expectedStatusMax, {
    message: "the minimum status must not be above the maximum",
    path: ["expectedStatusMax"],
  })
  .refine((check) => check.timeoutSeconds <= check.intervalSeconds, {
    message: "the timeout must not be longer than the interval",
    path: ["timeoutSeconds"],
  });

/**
 * Cookie-based session affinity of an origin pool (feature
 * session-affinity-v1): the signed cookie pins a client to the origin that
 * served it for ttlSeconds. Kept while off.
 */
export const sessionAffinity = z.object({
  enabled: z.boolean().default(false),
  ttlSeconds: z.number().int().min(60).max(604_800).default(3600),
});

/** Origin pool behaviour: load balancing, health, TLS, connections, WebSocket. */
export const originSettings = z.object({
  policy: loadBalancePolicy.default("weighted_random"),
  /** Verify certificates of HTTPS origins (against tlsTrust). */
  tlsVerify: z.boolean().default(true),
  /**
   * The trust anchors of the verification: the node's trust store, or only
   * the Origin CA (feature origin-ca-v1), whose revoked certificates nodes
   * refuse. originCa needs tlsVerify (ORIGIN_TLS_TRUST_REQUIRES_VERIFY), no
   * S3 origin (ORIGIN_CA_S3) and the Origin CA (ORIGIN_CA_NOT_FOUND).
   */
  tlsTrust: z.enum(["system", "originCa"]).default("system"),
  /**
   * Present the cluster's origin client certificate to HTTPS origins that
   * request one (feature origin-mtls-v1; not to S3 origins). Needs the origin
   * client CA (ORIGIN_CLIENT_CA_NOT_FOUND).
   */
  clientCertificate: z.boolean().default(false),
  /** Passive health check: consecutive failures that mark an origin down. */
  maxFails: z.number().int().min(1).max(100).default(3),
  /** Passive health check: seconds before a down origin is tried again. */
  recoverySeconds: z.number().int().min(1).max(3600).default(30),
  connectTimeoutMs: z.number().int().min(100).max(120_000).default(10_000),
  sendTimeoutMs: z.number().int().min(100).max(3_600_000).default(60_000),
  readTimeoutMs: z.number().int().min(100).max(3_600_000).default(60_000),
  /** Reuse upstream connections. */
  keepalive: z.boolean().default(true),
  keepaliveIdleSeconds: z.number().int().min(1).max(3600).default(60),
  keepaliveMaxRequests: z.number().int().min(1).max(100_000).default(1000),
  /** Proxy WebSocket upgrades to the origin. */
  websocket: z.boolean().default(true),
  /**
   * HTTP version of the requests to the origins (http2: feature
   * origin-http2-v1): HTTP/2 over TLS (ALPN h2) to HTTPS origins and with
   * prior knowledge (h2c) to HTTP ones, never falling back to HTTP/1.1.
   * WebSocket upgrades use HTTP/1.1 either way.
   */
  protocol: originProtocol.default("http1"),
  /**
   * Proxy gRPC requests (Content-Type application/grpc) over HTTP/2 end to
   * end: streamed both ways, never cached, not inspected by the OWASP CRS.
   * Requires protocol http2.
   */
  grpc: z.boolean().default(false),
  activeHealthCheck: activeHealthCheck.prefault({}),
  sessionAffinity: sessionAffinity.prefault({}),
  /** Origins a request tries at most, 1-5 (site-content-v1 unless 3). */
  tries: z.number().int().min(1).max(5).default(3),
  /** Retry after 502, 503 and 504 responses of an origin (site-content-v1 when off). */
  statusRetry: z.boolean().default(true),
});

/** exclude: every parameter but queryParams (site-content-v1). */
const cacheKeyQuery = z.enum(["all", "ignore", "include", "exclude"]);

/** How the cache key of every request of a site is composed. */
export const cacheKeyPolicy = z
  .object({
    query: cacheKeyQuery.default("all"),
    /**
     * Parameters kept by `include` or dropped by `exclude`; under `exclude` a
     * name may end in "*" for every name with that prefix ("utm_*"), under
     * `include` "*" is an ordinary character.
     */
    queryParams: z.array(queryParamName).max(32).default([]),
    /** Sort parameters so that their order does not matter. */
    sortQuery: z.boolean().default(false),
    /** Request headers whose values vary the key. */
    headers: z.array(headerName).max(8).default([]),
    /** Cookies whose values vary the key. */
    cookies: z.array(cookieName).max(8).default([]),
    /** Separate mobile and desktop user agents. */
    deviceType: z.boolean().default(false),
    /** Include the Host; when off, all domains of the site share cached objects. */
    includeHost: z.boolean().default(true),
  })
  .superRefine((key, ctx) => {
    // Other modes keep "*" as a literal character, as before the exclude mode.
    if (key.query !== "exclude") return;
    key.queryParams.forEach((name, i) => {
      const star = name.indexOf("*");
      if (star !== -1 && (star !== name.length - 1 || name.length === 1))
        ctx.addIssue({
          code: "custom",
          message: '"*" may only end an excluded parameter name',
          path: ["queryParams", i],
        });
    });
  });

/** A PURGE key: 16-256 printable ASCII characters without spaces. */
export const purgeKey = z
  .string()
  .regex(/^[\x21-\x7e]{16,256}$/, "16-256 printable characters without spaces");

/**
 * The PURGE method (site-content-v1): `PURGE <URL>` with the key in
 * X-Purge-Key purges the URL on every node of the cluster. The key is
 * write-only: omit it to keep the stored one; enabling needs one
 * (PURGE_KEY_REQUIRED).
 */
export const purgeMethodInput = z.object({
  enabled: z.boolean().default(false),
  key: purgeKey.optional(),
});

export const cacheSettings = z.object({
  cacheKey: cacheKeyPolicy.prefault({}),
  /** Fetch and cache large files in 1 MiB slices (Range requests). */
  rangeSlice: z.boolean().default(false),
  /**
   * Forward the origin's Cache-Tag response header to clients. Off, the edge
   * removes it; nodes index the tags of cached objects either way.
   */
  keepCacheTag: z.boolean().default(false),
  /** Send X-Cache to clients (site-content-v1 when off). */
  xCache: z.boolean().default(true),
  purgeMethod: purgeMethodInput.prefault({}),
});

/** Charsets a site may add to its text responses ("off": none). */
export const CHARSETS = [
  "utf-8",
  "gbk",
  "gb18030",
  "gb2312",
  "big5",
  "iso-8859-1",
  "shift_jis",
  "euc-kr",
] as const;
/** Largest request body limit: 10 GiB. */
export const MAX_REQUEST_BODY_LIMIT = 10 * 1024 * 1024 * 1024;
/** A site's body limit unless set: the nodes' former global 100 MiB. */
export const DEFAULT_REQUEST_BODY_LIMIT = 100 * 1024 * 1024;

/**
 * Content settings of a site (site-content-v1 unless at their defaults):
 * the charset added to text/*, application/javascript, application/json and
 * application/xml responses (force: also replace one the response names;
 * uppercase: send the name in upper case), and the largest request body by
 * Content-Length (0: no limit), 413 above it.
 */
export const contentSettings = z.object({
  charset: z
    .object({
      name: z.enum(["off", ...CHARSETS]).default("off"),
      force: z.boolean().default(false),
      uppercase: z.boolean().default(false),
    })
    .prefault({}),
  requestBodyLimit: z
    .number()
    .int()
    .min(0)
    .max(MAX_REQUEST_BODY_LIMIT)
    .default(DEFAULT_REQUEST_BODY_LIMIT),
  /**
   * Largest request body by Content-Length the rules read (request body fields, form_value and
   * json_value; rules-body-v1); larger ones count as truncated.
   */
  rulesBodyLimit: z
    .number()
    .int()
    .min(RULES_BODY_LIMIT.min)
    .max(RULES_BODY_LIMIT.max)
    .default(RULES_BODY_LIMIT.default),
});

/**
 * The listener ports a site is served on (sorted, without duplicates): 80
 * and its cluster's extra HTTP ports, 443 and its extra HTTPS ports. HTTPS
 * ports serve only with a certificate. Default: 80 and 443.
 */
const sitePorts = z.object({
  http: z
    .array(port)
    .max(17)
    .transform((ports) => [...new Set(ports)].sort((a, b) => a - b)),
  https: z
    .array(port)
    .max(17)
    .transform((ports) => [...new Set(ports)].sort((a, b) => a - b)),
});
export const DEFAULT_SITE_PORTS = { http: [80], https: [443] } as const;

export const siteCreateInput = z.object({
  /** Correlates an uncertain submission with its committed site.create audit entry. */
  requestId: uuid.optional(),
  /** Defaults to the first domain. */
  name: z.string().trim().min(1).max(100).optional(),
  clusterId: uuid.optional(),
  /**
   * `a.com`, `*.a.com` (one label), `.a.com` (any depth) or `~pattern`
   * (whole host, at most 10); Unicode hosts are stored as Punycode
   * (DOMAIN_INVALID when UTS #46 refuses them).
   */
  domains: siteDomains,
  streamPolicies: streamPolicies.optional(),
  origins: siteOrigins.refine((rows) =>
    rows.every(
      (o) =>
        !o.obs ||
        (o.obs.credentialsAction === "replace" && !o.obs.originId && !o.obs.credentialVersion),
    ),
  ),
  cacheRules: z.array(cacheRuleInput).max(64).default([]),
  /** grpc needs protocol http2 (ORIGIN_GRPC_REQUIRES_HTTP2). */
  originSettings: originSettings.prefault({}),
  cacheSettings: cacheSettings.prefault({}),
  /** Omitted: 80 and 443 (SITE_PORT_UNAVAILABLE, SITE_PORTS_EMPTY). */
  ports: sitePorts.optional(),
  contentSettings: contentSettings.prefault({}),
  /** Tag names (any case matches an existing tag); at most 10. */
  tags: siteTagNames.default([]),
});

export const obsStatus = obsTarget.extend({
  credentialsConfigured: z.literal(true),
  credentialVersion: z.number().int(),
});

const origin = originFields.omit({ s3: true, obs: true }).extend({
  obs: obsStatus.optional(),
  id: uuid,
  port,
  /** Secrets are never returned. */
  s3: z.object({ region: z.string(), bucket: z.string(), accessKeyId: z.string() }).nullable(),
});
const cacheRule = z.object({
  id: uuid,
  priority: z.number().int(),
  /** The request condition; "true" matches every request. */
  expression: z.string(),
  /** The expression's structured form when it has one (the builder), else empty. */
  pathPrefixes: z.array(z.string()),
  paths: z.array(z.string()),
  extensions: z.array(z.string()),
  statusCodes: z.array(z.number().int()),
  minSizeBytes: z.number().int(),
  maxSizeBytes: z.number().int(),
  action: cacheAction,
  edgeTtlSeconds: z.number().int(),
  originCacheControl,
  staleWhileRevalidateSeconds: z.number().int(),
  staleIfErrorSeconds: z.number().int(),
  cacheAuthorized: z.boolean(),
  browserTtlSeconds: z.number().int(),
  cacheSetCookie: z.boolean(),
});

/** Whether the site's configuration runs on its cluster's online nodes. */
const siteDelivery = z.object({
  /**
   * disabled; pending: no online node runs the site yet; partial: some online
   * nodes run an older version of it or have an unhealthy data plane; live:
   * every online node runs its latest version.
   */
  state: z.enum(["disabled", "pending", "partial", "live"]),
  /** Online active nodes of the site's cluster. */
  totalNodes: z.number().int(),
  /**
   * Of those, nodes whose applied configuration has the site (any version);
   * for a disabled site, the nodes that still run it.
   */
  servingNodes: z.number().int(),
  /** Of those, nodes running the site's latest version with a healthy data plane. */
  currentNodes: z.number().int(),
  /**
   * Set while the cluster's configuration canary holds the site's latest
   * version back from the nodes outside the canary: when its window ends
   * and whether every node then gets the version without the operator.
   */
  canary: z.object({ endsAt: isoDateTime, autoPromote: z.boolean() }).nullable(),
});

/** Where a name points compared with the addresses of its cluster's nodes (lib/dns-check). */
const dnsPointing = z.enum(["ok", "elsewhere", "unresolved", "unknown", "unchecked"]);

/**
 * What a site needs to serve its domains: DNS pointing to the cluster's
 * nodes, a certificate covering the domains (when it has one) and the
 * nodes running its latest version.
 */
export const siteLaunch = z.object({
  /**
   * The cluster's edge addresses (A and AAAA): the scheduling addresses of
   * its online active nodes, configured ones or else the public addresses
   * they report.
   */
  addresses: z.array(z.string()),
  domains: z.array(
    z.object({
      /** As on the site ("*.example.com" for a wildcard). */
      name: z.string(),
      /** The name looked up: the domain, or a fixed label under a wildcard; "" when unchecked. */
      probe: z.string(),
      /**
       * ok: every address it resolves to is one of the cluster's active
       * nodes'; elsewhere: some address is not; unresolved: no A or AAAA
       * record; unknown: the lookup failed or no node address is known;
       * unchecked: a `.a.com` or `~pattern` domain, which names no single
       * host to look up.
       */
      pointing: dnsPointing,
    }),
  ),
  certificate: z.object({
    /**
     * none: the site has no certificate; covered: its chain covers every
     * domain; uncovered: it does not cover `uncovered`; issuing: an ACME
     * issuance is pending or running; failed: the last one failed
     * (`error`, a certificate error code); expired.
     */
    state: z.enum(["none", "covered", "uncovered", "issuing", "failed", "expired"]),
    id: uuid.nullable(),
    name: z.string(),
    /**
     * Domains the current chain does not cover (all of them before the
     * first issuance); `.a.com` and `~pattern` domains are not checked.
     */
    uncovered: z.array(z.string()),
    error: z.string(),
  }),
  delivery: siteDelivery,
});

export const site = z.object({
  id: uuid,
  name: z.string(),
  /** A disabled site is not shipped to nodes. */
  enabled: z.boolean(),
  /** The action the site's usage protection applied and holds (maintenance mode or disabled). */
  usageGuardHeld: z.enum(["maintenance", "disable"]).nullable(),
  /** When the site's development mode ends; null while off. */
  developmentModeUntil: isoDateTime.nullable(),
  clusterId: uuid,
  clusterName: z.string(),
  /** In ASCII (Punycode) form: `a.com`, `*.a.com`, `.a.com`, `~pattern`. */
  domains: z.array(z.string()),
  /** First label of the CNAME target `<prefix>.<cluster domain>` (DNS bindings). */
  cnamePrefix: z.string(),
  /** The site's tags by name (console only; nodes never see them). */
  tags: z.array(siteTagRef),
  origins: z.array(origin),
  cacheRules: z.array(cacheRule),
  originSettings: originSettings.required(),
  streamPolicies: streamPolicies.optional(),
  cacheSettings: z.object({
    cacheKey: cacheKeyPolicy.required(),
    rangeSlice: z.boolean(),
    keepCacheTag: z.boolean(),
    xCache: z.boolean(),
    /** The key itself is never returned. */
    purgeMethod: z.object({ enabled: z.boolean(), keySet: z.boolean() }),
  }),
  contentSettings: contentSettings.required(),
  cacheGeneration: z.number().int(),
  /** The listener ports the site is served on (HTTPS ones only with a certificate). */
  ports: z.object({ http: z.array(z.number().int()), https: z.array(z.number().int()) }),
  delivery: siteDelivery,
  createdAt: isoDateTime,
  updatedAt: isoDateTime,
});

export const revision = z.object({
  clusterId: uuid,
  revision: z.number().int(),
  contentHash: z.string(),
  siteCount: z.number().int(),
  /** English text; the UI renders `reasonCode` with `reasonParams` instead. */
  reason: z.string(),
  /** Empty for revisions published before reason codes existed. */
  reasonCode: z.string(),
  reasonParams: z.record(z.string(), z.union([z.string(), z.number()])),
  createdAt: isoDateTime,
});

/** A site named in a configuration change. */
const changedSite = z.object({ id: uuid, name: z.string() });

/** The sites one configuration adds, changes and removes against another (by name). */
const siteChanges = z.object({
  added: z.array(changedSite),
  changed: z.array(changedSite),
  removed: z.array(changedSite),
});

/** What rolling back to `revision` would publish, against the cluster's latest revision. */
export const rollbackPreview = z.object({
  revision: z.number().int(),
  currentRevision: z.number().int().nullable(),
  /** The content equals the latest revision's: the rollback publishes nothing new. */
  unchanged: z.boolean(),
  sites: siteChanges,
});

export const siteMutationResult = z.object({
  site,
  revision,
  /** sites.update: the site's ACME certificate, reissued for domains it did not cover. */
  certificateReissue: z.object({ id: uuid, name: z.string() }).optional(),
});

/** Optimistic concurrency: the `updatedAt` the caller last read; a mismatch is a 409. */
export const expectedUpdatedAt = isoDateTime.optional();

export const siteSetEnabledInput = z.object({
  id: uuid,
  enabled: z.boolean(),
  expectedUpdatedAt,
});

export const MAX_ADDRESSES_PER_NODE = 32;
export const SUPPORTED_MAX_BACKUP_LEVEL = 10;
export const backupLevel = z.number().int().min(0).max(SUPPORTED_MAX_BACKUP_LEVEL);
const addressPolicy = {
  maxBackupLevel: backupLevel,
  supportedMaxBackupLevel: z.number().int(),
  maxAddressesPerNode: z.number().int(),
  addressPolicyVersion: uuid,
};

export const cluster = z.object({
  ...addressPolicy,
  addressReferences: z.array(
    z.object({
      nodeId: uuid,
      node: z.string(),
      address: z.string(),
      level: z.number().int(),
      lines: z.array(z.string()),
      rules: z.array(z.string()),
    }),
  ),
  id: uuid,
  name: z.string(),
  description: z.string(),
  nodeCount: z.number().int(),
  onlineNodeCount: z.number().int(),
  /** Online active nodes: what the configuration is delivered to now. */
  liveNodeCount: z.number().int(),
  /** Of those, nodes running their target revision (with a canary: stable or candidate). */
  appliedNodeCount: z.number().int(),
  siteCount: z.number().int(),
  latestRevision: revision.nullable(),
  /** How its HTTP(S) listeners find the client address (clusters.clientIp has the details). */
  clientIpMode: z.enum(["direct", "proxy_protocol", "header"]),
  /** The cache zone of every node (a node may override the size). */
  cache: z.object({ maxSizeGb: z.number().int(), inactiveDays: z.number().int() }),
  createdAt: isoDateTime,
});

const clusterName = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9-]*$/, "lowercase letters, digits and dashes only");

export const clusterCreateInput = z.object({
  maxBackupLevel: backupLevel.optional(),
  name: clusterName,
  description: z.string().trim().max(500).default(""),
});

export const clusterUpdateInput = z.object({
  maxBackupLevel: backupLevel.optional(),
  expectedAddressPolicyVersion: uuid.optional(),
  id: uuid,
  name: clusterName.optional(),
  description: z.string().trim().max(500).optional(),
});

/** Cache zone sizes: 1 GiB to 64 TiB. */
export const CACHE_SIZE_GB_RANGE = { min: 1, max: 65_536 } as const;
const cacheSizeGb = z.number().int().min(CACHE_SIZE_GB_RANGE.min).max(CACHE_SIZE_GB_RANGE.max);

/**
 * The cluster's cache zone: its size on every node and how long unrequested
 * objects stay. A structural change: nodes reload nginx.
 */
export const clusterCacheInput = z.object({
  id: uuid,
  maxSizeGb: cacheSizeGb,
  inactiveDays: z.number().int().min(1).max(90),
});

export const regionCode = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9][a-z0-9-]{0,31}$/, "lowercase letters, digits and dashes only");

export const region = z.object({
  id: uuid,
  name: z.string(),
  code: z.string(),
  nodeGroupCount: z.number().int(),
  createdAt: isoDateTime,
});

export const regionCreateInput = z.object({
  name: z.string().trim().min(1).max(64),
  code: regionCode,
});

export const regionUpdateInput = z.object({
  id: uuid,
  name: z.string().trim().min(1).max(64).optional(),
  code: regionCode.optional(),
});

export const nodeGroup = z.object({
  id: uuid,
  clusterId: uuid,
  name: z.string(),
  isDefault: z.boolean(),
  /** Nodes of canary groups get candidate revisions first (configuration canary). */
  isCanary: z.boolean(),
  regionId: uuid.nullable(),
  regionName: z.string().nullable(),
  regionCode: z.string().nullable(),
  nodeCount: z.number().int(),
  createdAt: isoDateTime,
});

const nodeGroupName = z.string().trim().min(1).max(64);

export const nodeGroupCreateInput = z.object({
  clusterId: uuid,
  name: nodeGroupName,
  regionId: uuid.nullable().default(null),
  isCanary: z.boolean().default(false),
});

export const nodeGroupUpdateInput = z.object({
  id: uuid,
  name: nodeGroupName.optional(),
  regionId: uuid.nullable().optional(),
  isCanary: z.boolean().optional(),
});

/** Configuration canary policy of a cluster. */
const rolloutPolicy = z.object({
  enabled: z.boolean(),
  /** Observation window. */
  windowSeconds: z.number().int().min(60).max(3600),
  /** Promote automatically when the window passes; otherwise wait for the operator. */
  autoPromote: z.boolean(),
  /** Roll back when the canary 5xx ratio exceeds max(baseline × multiplier, floor). */
  errorRatioMultiplier: z.number().min(1).max(100),
  errorRatioFloor: z.number().min(0.001).max(1),
  /** …and the canary nodes served at least this many requests in the window. */
  minRequests: z.number().int().min(1).max(1_000_000),
});

const rolloutState = z.enum([
  "idle",
  "canary",
  "awaiting_promotion",
  "promoted",
  "rolled_back",
  "direct",
]);

const rolloutOutcome = z.enum([
  "",
  "auto_promote",
  "manual_promote",
  "apply_failed",
  "apply_timeout",
  "unhealthy",
  "error_ratio",
  "manual_abort",
  "no_canary",
  "policy_disabled",
  "manual_rollback",
  "withdrawn",
]);

export const clusterRollout = z.object({
  clusterId: uuid,
  policy: rolloutPolicy,
  state: rolloutState,
  /** Revision of the non-canary nodes. */
  stableRevision: z.number().int().nullable(),
  /** Revision of the canary nodes while a rollout runs. */
  candidateRevision: z.number().int().nullable(),
  /** The candidate that was promoted or rolled back last. */
  lastCandidateRevision: z.number().int().nullable(),
  windowStartedAt: isoDateTime.nullable(),
  windowEndsAt: isoDateTime.nullable(),
  outcome: rolloutOutcome,
  finishedAt: isoDateTime.nullable(),
  canaryNodes: z.array(
    z.object({
      id: uuid,
      name: z.string(),
      online: z.boolean(),
      appliedRevision: z.number().int(),
      /** Takes part in the running window. */
      participating: z.boolean(),
    }),
  ),
  /** Traffic of the running window: canary nodes and the others (baseline). */
  window: z
    .object({
      canaryRequests: z.number().int(),
      canary5xx: z.number().int(),
      baselineRequests: z.number().int(),
      baseline5xx: z.number().int(),
    })
    .nullable(),
  /**
   * While a rollout runs: the sites the candidate adds, changes and removes
   * against the stable revision, and why the revisions after the stable one
   * were published (without repeats).
   */
  candidateChanges: z.object({ sites: siteChanges, reasons: z.array(revision) }).nullable(),
  /** Last change of the policy; `expectedUpdatedAt` of a policy update compares with it. */
  policyUpdatedAt: isoDateTime,
  /** Last change of any kind (every rollout step moves it). */
  updatedAt: isoDateTime,
});

/** `expectedUpdatedAt` is the rollout's `policyUpdatedAt` (its `updatedAt` passes too). */
export const rolloutPolicyInput = rolloutPolicy.extend({ id: uuid, expectedUpdatedAt });

/** How a node holds the dynamic bans, from its last heartbeat (nodes with bans-v1). */
const nodeBanStatus = z.object({
  /** Highest ban sequence applied to the data plane (decimal). */
  appliedSequence: z.string(),
  entries: z.number().int(),
  capacity: z.number().int(),
  /** Manual bans the node could not hold (at most 100 ids). */
  unappliedIds: z.array(z.string()),
  unapplied: z.number().int(),
  /** Platform bans held by nftables (kernel-ban-v1). */
  kernelEntries: z.number().int(),
  /** Automatic bans dropped to make room since the agent started (decimal). */
  autoEvicted: z.string(),
  reportedAt: isoDateTime,
  /** The cluster's connection limits are enforced in the kernel (conn-limit-v1). */
  connectionLimitsActive: z.boolean().optional(),
  /** Why they are not (the node's message); absent or empty otherwise. */
  connectionLimitsError: z.string().optional(),
});

export const networkCounters = z.object({
  bootId: z.uuid(),
  sampledAt: isoDateTime,
  interfaces: z
    .array(
      z.object({
        name: z.string().min(1).max(64),
        bytesReceived: z.string().regex(/^(0|[1-9][0-9]{0,19})$/),
        bytesSent: z.string().regex(/^(0|[1-9][0-9]{0,19})$/),
      }),
    )
    .max(256),
});
export const nodeTrafficLimitInput = z.object({
  id: uuid,
  bytesLimit: z
    .string()
    .regex(/^[1-9][0-9]{0,37}$/)
    .nullable(),
  interfaces: z.array(z.string().min(1).max(64)).max(64).default([]),
  reset: z.boolean().default(false),
});
const nodeTrafficLimit = z.object({
  bytesLimit: z.string(),
  interfaces: z.array(z.string()),
  bytesReceived: z.string(),
  bytesSent: z.string(),
  startedAt: isoDateTime,
  reachedAt: isoDateTime.nullable(),
  measuredAt: isoDateTime,
});

/** Host metrics of a node's last heartbeat (nodes with metrics-v1). */
const nodeMetrics = z.object({
  /** CPU used by the whole host, 0-100. */
  cpuPercent: z.number(),
  load1: z.number(),
  load5: z.number(),
  load15: z.number(),
  memoryUsedBytes: z.number(),
  memoryTotalBytes: z.number(),
  /** Bits per second sent on non-loopback interfaces. */
  egressBps: z.number(),
  network: networkCounters.optional(),
  activeConnections: z.number(),
  reportedAt: isoDateTime,
});

/**
 * An address DNS and probes use for a node: configured by the operator (with
 * a level) or, without configured ones, a public address the node reports
 * (level 0). `reachable` is false while the probes count it as down.
 */
const nodeSchedulingAddress = z.object({
  address: z.string(),
  level: z.number().int(),
  source: z.enum(["reported", "configured"]),
  reachable: z.boolean(),
});

/** Why a node could not load a certificate (CertificateFailure.reason). */
export const certificateFailureReason = z.enum([
  "invalid_material",
  "fingerprint_mismatch",
  "unavailable",
]);

const nodeCertificateFailure = z.object({
  certificateId: uuid,
  /** "" when the certificate no longer exists. */
  certificateName: z.string(),
  reason: certificateFailureReason,
  /** The node serves the certificate's earlier material (else its handshakes are refused). */
  servingEarlier: z.boolean(),
});

/**
 * The node channel address a node (or probe) uses: what it reports
 * (channel-follow-v1; url null for older agents) and what the console saw
 * of its latest connection.
 */
export const nodeChannelStatus = z.object({
  url: z.string().nullable(),
  serverName: z.string(),
  /** The address before its last switch, tried while url fails. */
  fallbackUrl: z.string().nullable(),
  fallbackServerName: z.string(),
  /** It runs on the fallback because url failed. */
  onFallback: z.boolean(),
  /** How url was set: the enrollment, the console's address, or `edgeweir-node set-server`. */
  source: z.enum(["enroll", "console", "command"]).nullable(),
  switchedAt: isoDateTime.nullable(),
  /** The last failed check of an address (channelErrorDefs code; message is the agent's). */
  error: z
    .object({
      code: z.string(),
      message: z.string(),
      url: z.string(),
      serverName: z.string(),
      at: isoDateTime,
    })
    .nullable(),
  /** TLS server name of the latest connection; "" when it sent none (an IP address). */
  observedServerName: z.string(),
  /** The latest connection came through the WebSocket entry. */
  observedWebSocket: z.boolean(),
  observedAt: isoDateTime,
});

/**
 * How a node or probe stands to the node channel address the console gives
 * out (nodeChannelStateOf): current, pending (not switched yet), failed (its
 * check of the address failed), fallback (its own address fails), upgrade
 * (an agent without channel-follow-v1 on another address), unknown (no
 * connection seen yet).
 */
const nodeChannelState = z.enum(["current", "pending", "failed", "fallback", "upgrade", "unknown"]);

export const node = z.object({
  id: uuid,
  name: z.string(),
  clusterId: uuid,
  clusterName: z.string(),
  nodeGroupId: uuid.nullable(),
  nodeGroupName: z.string().nullable(),
  regionName: z.string().nullable(),
  hostname: z.string(),
  status: z.enum(["active", "disabled"]),
  online: z.boolean(),
  lastSeenAt: isoDateTime.nullable(),
  enrolledAt: isoDateTime.nullable(),
  agentVersion: z.string(),
  supportedFeatures: z.array(z.string()),
  upgradeRequired: z.boolean(),
  engine: z.string(),
  engineVersion: z.string(),
  os: z.string(),
  arch: z.string(),
  ipAddresses: z.array(z.string()),
  certFingerprint: z.string().nullable(),
  certNotAfter: isoDateTime.nullable(),
  appliedRevision: z.number().int(),
  appliedContentHash: z.string(),
  /** The revision this node should run (with a canary: stable or candidate). */
  targetRevision: z.number().int().nullable(),
  applyState: applyState.nullable(),
  applyMessage: z.string(),
  dataPlaneHealthy: z.boolean(),
  /** Null for nodes without dynamic bans (bans-v1). */
  banStatus: nodeBanStatus.nullable(),
  /** The node also probes the other nodes from its node group's region. */
  probeEnabled: z.boolean(),
  /** Null until a node with metrics-v1 reports. */
  metrics: nodeMetrics.nullable(),
  trafficLimit: nodeTrafficLimit.nullish(),
  schedulingAddresses: z.array(nodeSchedulingAddress),
  ...addressPolicy,
  addressesVersion: z.string(),
  probePortCount: z.number().int(),
  schedulingLevels: z.object({ A: z.number().int().nullable(), AAAA: z.number().int().nullable() }),
  /** Legacy summary: lowest selected level across both families. */
  schedulingLevel: z.number().int(),
  /**
   * Source address of the node's latest connection to the console (its
   * public address behind NAT, or a proxy's). Null before it connects.
   */
  remoteAddress: z.string().nullable(),
  /**
   * Why DNS cannot answer with the node: no_public_address when it reports
   * no public address and none is configured.
   */
  dnsIssue: z.enum(["no_public_address"]).nullable(),
  /**
   * Why the node channel refused the node's own client certificate since
   * its last heartbeat: an OpenSSL verify code, CERT_HAS_EXPIRED when the
   * node must enroll again.
   */
  authError: z.string().nullable(),
  /**
   * The node's cache zone size (null: the cluster's) and its disk usage as
   * last measured (null until a node with cache-zone-v1 reports it).
   */
  cache: z.object({
    maxSizeGb: z.number().int().nullable(),
    usage: z
      .object({
        usedBytes: z.number(),
        maxBytes: z.number(),
        measuredAt: isoDateTime,
      })
      .nullable(),
  }),
  /**
   * Certificates of the applied revision the node could not load
   * (certificate-isolation-v1): it serves earlier material for them
   * (servingEarlier) or refuses their TLS handshakes. Empty for other nodes.
   */
  certificateFailures: z.array(nodeCertificateFailure),
  /** Null until the node connects with a console that records it. */
  channel: nodeChannelStatus.nullable(),
  /**
   * How far the node's clock is ahead of the console's (ms, negative:
   * behind) as last reported, and whether that is beyond the alert policy's
   * clockSkewSeconds. Null for nodes before v1.5.0.
   */
  clock: z
    .object({ offsetMs: z.number().int(), measuredAt: isoDateTime, skewed: z.boolean() })
    .nullable(),
  /**
   * Where the node's public address is, from the node's GeoIP databases:
   * country (ISO 3166-1 alpha-2, "" unknown), subdivision and, with a City
   * MMDB, coordinates. The console's optional offline database fills missing
   * countries; source=ipinfo identifies that country-level approximation.
   */
  location: z
    .object({
      address: z.string(),
      country: z.string(),
      subdivision: z.string(),
      latitude: z.number().nullable(),
      longitude: z.number().nullable(),
      source: z.literal("ipinfo").optional(),
    })
    .nullable(),
  /**
   * When the operator asked the node to decommission itself
   * (decommission-v1); null when no decommission waits. The node is deleted
   * once it has done so.
   */
  decommissionRequestedAt: isoDateTime.nullable(),
  /** Why the node's last decommission failed (its error code and reason), null otherwise. */
  decommissionError: z.string().nullable(),
});

export const nodeUpdateInput = z.object({
  id: uuid,
  name: z.string().trim().min(1).max(64).optional(),
  nodeGroupId: uuid.optional(),
});

/** The node's own cache zone size (cache-zone-v1); null uses the cluster's. */
export const nodeCacheInput = z.object({ id: uuid, maxSizeGb: cacheSizeGb.nullable() });

export const enrollmentTokenInput = z.object({
  clusterId: uuid,
  /** Defaults to the cluster's default node group. */
  nodeGroupId: uuid.optional(),
  nodeName: z.string().trim().max(64).default(""),
  ttlMinutes: z
    .number()
    .int()
    .min(5)
    .max(7 * 24 * 60)
    .default(60),
});

/** Why nodes on other networks may not reach the console URL or the node channel URL. */
const consoleUrlWarning = z.enum(CONSOLE_URL_WARNINGS);

export const enrollmentTokenResult = z.object({
  tokenId: uuid,
  token: z.string(),
  expiresAt: isoDateTime,
  serverUrl: z.string(),
  caSha256: z.string(),
  installCommand: z.string(),
  /** The console URL (install.sh) or the node channel URL may be out of the nodes' reach. */
  warnings: z.array(consoleUrlWarning),
});

/** Whether a token was used yet, and the node it enrolled. */
export const enrollmentTokenStatus = z.object({
  tokenId: uuid,
  expiresAt: isoDateTime,
  usedAt: isoDateTime.nullable(),
  /** Null until the token is used, or after the node was deleted. */
  node: node.nullable(),
});

/** Kinds of what needs the operator, most pressing first. */
export const ATTENTION_KINDS = [
  "nodes_unhealthy",
  "dns_failed",
  "dns_blocked",
  "upgrade_failed",
  "canary_rolled_back",
  "canary_awaiting_promotion",
  "canary_running",
  "nodes_lagging",
  "nodes_no_address",
] as const;

/**
 * Something of a cluster that needs the operator: a canary running (until
 * `at`), awaiting promotion or rolled back (at `at`, for a day); a failed
 * (`revision`) or blocked DNS publication; an upgrade (to `version`) that
 * failed within a day; `count` nodes unhealthy (offline after connecting,
 * failed to apply, data plane down, refused certificate), lagging behind
 * their target revision, or without an address DNS can use.
 */
const attentionItem = z.object({
  kind: z.enum(ATTENTION_KINDS),
  clusterId: uuid,
  clusterName: z.string(),
  revision: z.number().int().nullable(),
  at: isoDateTime.nullable(),
  count: z.number().int(),
  version: z.string(),
});

export const overview = z.object({
  clusters: z.number().int(),
  nodes: z.number().int(),
  onlineNodes: z.number().int(),
  sites: z.number().int(),
  revisions: z.array(revision),
  /** What needs the operator now; empty when all is well. */
  attention: z.array(attentionItem),
});

/** Time windows the analytics views offer, each ending now. */
export const analyticsRange = z.enum(["1h", "6h", "24h", "7d", "30d"]);

/** Traffic counters of one time bucket or a whole period, summed over nodes and sites. */
const trafficCounters = {
  requests: z.number().int(),
  bytesSent: z.number().int(),
  bytesReceived: z.number().int(),
  cacheHits: z.number().int(),
  cacheMisses: z.number().int(),
  /** Responses by status class. */
  status2xx: z.number().int(),
  status3xx: z.number().int(),
  status4xx: z.number().int(),
  status5xx: z.number().int(),
};

const trafficPoint = z.object({ time: isoDateTime, sampled: z.boolean(), ...trafficCounters });

const trafficTotals = z.object({
  ...trafficCounters,
  /** Egress of the busiest bucket, in bytes per second. */
  peakBytesPerSecond: z.number(),
});

export const trafficInput = z.object({
  range: analyticsRange.default("24h"),
  /** Only this site; it must be visible to the caller. */
  siteId: uuid.optional(),
});

export const traffic = z.object({
  range: analyticsRange,
  /** Width of one point, in seconds. */
  bucketSeconds: z.number().int(),
  from: isoDateTime,
  to: isoDateTime,
  /** One point per bucket, oldest first; buckets without traffic are zero. */
  points: z.array(trafficPoint),
  totals: trafficTotals,
  /** The same-length period right before `from`, for change indicators. */
  previous: trafficTotals,
});

export const trafficTopInput = z.object({
  range: analyticsRange.default("24h"),
  limit: z.coerce.number().int().min(1).max(50).default(5),
});

/** A site or node ranked by requests over a period. */
export const trafficTopItem = z.object({
  id: uuid,
  name: z.string(),
  /** The cluster of the site or node. */
  parentId: z.string(),
  parentName: z.string(),
  requests: z.number().int(),
  bytesSent: z.number().int(),
  cacheHits: z.number().int(),
  cacheMisses: z.number().int(),
});

export const trafficBreakdownInput = z.object({
  range: analyticsRange.default("24h"),
  /** Only this site; it must be visible to the caller. */
  siteId: uuid.optional(),
  /** Sites, edge nodes, HTTP status codes or block reasons (requests refused or challenged). */
  by: z.enum(["site", "node", "status", "block_reason"]),
  /** What the items are ranked and plotted by; status codes and block reasons always count requests. */
  metric: z.enum(["requests", "bytesSent"]).default("requests"),
  /** With `by: status`, only codes of this class (4 → 4xx). */
  statusClass: z.coerce.number().int().min(1).max(5).optional(),
  limit: z.coerce.number().int().min(1).max(20).default(10),
});

/** One site, node, status code or block reason with its share of the metric. */
const trafficBreakdownItem = z.object({
  /** Site or node id, the status code ("404") or the block reason ("cc"). */
  id: z.string(),
  name: z.string(),
  /** The cluster of the site or node; null for status codes and block reasons. */
  parentId: z.string().nullable(),
  parentName: z.string().nullable(),
  total: z.number().int(),
  /** Per bucket, aligned with `times`. */
  series: z.array(z.number().int()),
});

export const trafficBreakdown = z.object({
  range: analyticsRange,
  bucketSeconds: z.number().int(),
  from: isoDateTime,
  to: isoDateTime,
  /** Start of each bucket, oldest first. */
  times: z.array(isoDateTime),
  /** The leading items over the range, largest first. */
  items: z.array(trafficBreakdownItem),
  /** The metric over everything the breakdown covers, so the remainder beyond `items` is known. */
  total: z.number().int(),
  totalSeries: z.array(z.number().int()),
});

/** A starred site, as the console home lists it. */
export const starredSite = z.object({
  id: uuid,
  name: z.string(),
  domains: z.array(z.string()),
});

export const siteStarInput = z.object({ id: uuid, starred: z.boolean() });

export const systemStatus = z.object({
  initialized: z.boolean(),
  version: z.string(),
  integrationAuthorization: z
    .object({ version: z.literal(1), phase: z.enum(["available", "pending", "completed"]) })
    .optional(),
  bootstrap: z
    .object({
      version: z.literal(1),
      enabled: z.boolean(),
      phase: z.enum(["available", "pending", "completed", "disabled"]),
    })
    .optional(),
  /** The demo account is on (settings.demo): sign-in offers it. */
  demo: z.boolean(),
});

export const setupInput = z.object({
  /** One-time token printed to the console's log at startup. */
  setupToken: z.string().trim().min(1).max(200),
  name: z.string().trim().min(1).max(100),
  email: z.email().trim().toLowerCase(),
  password: z.string().min(12).max(128),
});

/** Special-purpose origin addresses the platform allows (compiled into every cluster). */
export const originAllowList = z.object({
  /** Sorted, without duplicates. */
  cidrs: z.array(z.string()),
});

export const MAX_ORIGIN_ALLOWED_CIDRS = 256;

export const originAllowListInput = z.object({
  cidrs: z.array(cidr).max(MAX_ORIGIN_ALLOWED_CIDRS),
});

export const settings = z.object({
  version: z.string(),
  consoleUrl: z.string(),
  nodeApiUrl: z.string(),
  nodeCaSha256: z.string(),
  analyticsMode: z.enum(["lite", "clickhouse"]),
  /** When the setup wizard consumed the one-time setup token. */
  setupCompletedAt: isoDateTime.nullable(),
});

/**
 * The console's own TLS handshake with its node channel URL: ok when the
 * console's node CA answers, unreachable when no handshake completes,
 * mismatch when another certificate chain answers (something in front of
 * the console terminates TLS), refused when a URL saved in system settings
 * resolves to a special-purpose address the outbound policy does not allow
 * (no connection is made). Advisory only.
 */
const nodeChannelCheckResult = z.enum(["ok", "unreachable", "mismatch", "refused"]);

export const nodeChannelCheck = z.object({
  url: z.string(),
  result: nodeChannelCheckResult,
  /**
   * When the URL is unreachable or mismatched: the WebSocket entry at the console's public
   * address (or at the URL's own host on 443), checked through whatever is in front even while
   * the entry is closed; the first that is ok, otherwise the first with its result. Saving its
   * URL as the node channel URL opens the entry; enrolled nodes and probes follow. Null when not
   * checked.
   */
  candidate: z.object({ url: z.string(), result: nodeChannelCheckResult }).nullable(),
  checkedAt: isoDateTime,
});

/** A node channel URL: `https://`, `wss://` or `ws://host[:port]` without a path (nodeChannelOrigin). */
const nodeChannelUrl = z
  .string()
  .max(2048)
  .refine((value) => nodeChannelOrigin(value) !== undefined);

const agentCount = z.number().int();

/** The URL nodes and probes connect to: install commands carry it, enrolled ones follow it. */
export const nodeChannel = z.object({
  /** Saved in system settings; empty when none is saved. */
  url: z.string(),
  /** The URL new install commands carry and enrolled nodes and probes move to. */
  effectiveUrl: z.string(),
  source: z.enum(["setting", "environment", "default"]),
  /** The name nodes verify at effectiveUrl. */
  serverName: z.string(),
  /**
   * Names earlier URLs left in the node channel certificate (not the environment's), with the
   * nodes and probes (certificate still valid) that still connect with each: they verified it
   * on their latest connection, or report it as the address they use (a fallback kept for
   * later does not count). Removable once both are 0.
   */
  previousNames: z.array(z.object({ name: z.string(), nodes: agentCount, probes: agentCount })),
  /**
   * The WebSocket entry: open, closable (open only because an earlier URL used it), and the
   * nodes and probes that may still use it.
   */
  webSocket: z.object({
    open: z.boolean(),
    closable: z.boolean(),
    nodes: agentCount,
    probes: agentCount,
  }),
  /** Nodes and probes (certificate still valid), and those on effectiveUrl. */
  adoption: z.object({
    nodes: agentCount,
    nodesCurrent: agentCount,
    probes: agentCount,
    probesCurrent: agentCount,
  }),
});

/** Empty clears the saved value (EDGEWEIR_NODE_API_URL or the default applies). */
export const nodeChannelInput = z.object({
  url: z.union([z.literal(""), nodeChannelUrl]),
});

/** A name an earlier node channel URL left in the certificate (nodeChannel.previousNames). */
export const nodeChannelNameInput = z.object({ name: z.string().min(1).max(253) });

/** Where the console reads node release manifests unless configured otherwise. */
export const DEFAULT_NODE_RELEASE_BASE_URL =
  "https://github.com/marvinli001/edgeweir-node/releases/download";

/** Base URL of a node release mirror (`<base>/v<version>/checksums.txt`). */
export const releaseBaseUrl = z
  .url()
  .max(2048)
  .refine((value) => {
    const url = parseUrl(value);
    return (
      !!url &&
      ["https:", "http:"].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    );
  });

export const releaseSource = z.object({
  /** Saved in system settings; empty when none is saved. */
  url: z.string(),
  /** The base URL upgrades use now. */
  effectiveUrl: z.string(),
  source: z.enum(["setting", "environment", "default"]),
});

/** Empty clears the saved value (the environment or the default applies). */
export const releaseSourceInput = z.object({
  url: z.union([z.literal(""), releaseBaseUrl]),
});

const auditLogEntry = z.object({
  id: z.number().int(),
  occurredAt: isoDateTime,
  actorType: z.string(),
  actorId: z.string(),
  actorName: z.string(),
  /** Client address and user agent of the request; empty when no request carried the action. */
  ip: z.string(),
  userAgent: z.string(),
  action: z.string(),
  targetType: z.string(),
  targetId: z.string(),
  targetName: z.string(),
  metadata: z.record(z.string(), z.unknown()),
});

export const auditLogListInput = z.object({
  siteId: uuid.optional(),
  siteCreateRequestId: uuid.optional(),
  action: z.string().trim().max(100).optional(),
  targetType: z.string().trim().max(100).optional(),
  from: isoDateTime.optional(),
  to: isoDateTime.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

export const auditLogPage = z.object({
  items: z.array(auditLogEntry),
  total: z.number().int(),
});

export const auditLogFacets = z.object({
  actions: z.array(z.string()),
  targetTypes: z.array(z.string()),
});

export const siteUpdateInput = z.object({
  id: uuid,
  name: z.string().trim().min(1).max(100).optional(),
  domains: siteDomains.optional(),
  /** Replaces only the pool's stream policies. [] disables. Requires streamPreviewHash. */
  streamPolicies: streamPolicies.optional(),
  streamPreviewHash: z.string().length(64).optional(),
  origins: siteOrigins.optional(),
  obsRemovals: z.array(obsClear).max(32).optional(),
  cacheRules: z.array(cacheRuleInput).max(64).optional(),
  /**
   * Replaces the pool settings; omitted fields take their defaults, except
   * activeHealthCheck, sessionAffinity, protocol, grpc, tries, statusRetry,
   * tlsTrust and clientCertificate, which stay as they are when omitted.
   * The resulting grpc needs protocol http2 (ORIGIN_GRPC_REQUIRES_HTTP2).
   */
  originSettings: originSettings
    .extend({
      activeHealthCheck: activeHealthCheck.optional(),
      sessionAffinity: sessionAffinity.optional(),
      protocol: originProtocol.optional(),
      grpc: z.boolean().optional(),
      tries: z.number().int().min(1).max(5).optional(),
      statusRetry: z.boolean().optional(),
      tlsTrust: z.enum(["system", "originCa"]).optional(),
      clientCertificate: z.boolean().optional(),
    })
    .optional(),
  /**
   * Replaces the cache settings; keepCacheTag, xCache and purgeMethod stay
   * as they are when omitted.
   */
  cacheSettings: cacheSettings
    .extend({
      keepCacheTag: z.boolean().optional(),
      xCache: z.boolean().optional(),
      purgeMethod: purgeMethodInput.optional(),
    })
    .optional(),
  /** Replaces the content settings; rulesBodyLimit stays as it is when omitted. */
  contentSettings: contentSettings
    .extend({ rulesBodyLimit: contentSettings.shape.rulesBodyLimit.unwrap().optional() })
    .optional(),
  /**
   * Replaces the listener ports (SITE_PORT_UNAVAILABLE, SITE_PORTS_EMPTY,
   * SITE_HTTPS_PORT_NEEDS_CERTIFICATE); the HTTPS redirect's port must stay
   * among the HTTPS ports (HTTPS_REDIRECT_PORT_INVALID).
   */
  ports: sitePorts.optional(),
});

/** Parameters of a node error code (see node-errors.ts). */
const errorParams = z.record(z.string(), z.string());

/** Which check reported an origin's state: real traffic (passive) or the agent's probes (active). */
const originHealthSource = z.enum(["passive", "active"]);

/** Health of one origin as reported by the nodes (passive and active checks). */
export const originHealth = z.object({
  originId: uuid,
  /** Online nodes where either check currently marks the origin down. */
  downNodes: z.number().int(),
  /** Online nodes of the site's cluster. */
  onlineNodes: z.number().int(),
  /** The most recent failure across nodes: the node's text ... */
  lastError: z.string(),
  /** ... and its stable code (nodeErrorDefs) with parameters; empty when unknown. */
  lastErrorCode: z.string(),
  lastErrorParams: errorParams,
  lastFailureAt: isoDateTime.nullable(),
  /** One entry per node and check; a node's active entry only exists while active checks run. */
  nodes: z.array(
    z.object({
      nodeId: uuid,
      nodeName: z.string(),
      source: originHealthSource,
      healthy: z.boolean(),
      consecutiveFailures: z.number().int(),
      lastError: z.string(),
      lastErrorCode: z.string(),
      lastErrorParams: errorParams,
      lastFailureAt: isoDateTime.nullable(),
      /** End of a passive down period; always null for active entries. */
      downUntil: isoDateTime.nullable(),
      reportedAt: isoDateTime,
    }),
  ),
});

/**
 * url, prefix, site, host and tag purge cached objects; prefetch and sitemap
 * load URLs into the cache. host and tag need nodes with purge-tag-v1;
 * sitemap, and prefetching the mobile variant, need prefetch-v2.
 */
const cacheTaskType = z.enum(["url", "prefix", "site", "prefetch", "host", "tag", "sitemap"]);
const cacheTaskState = z.enum(["pending", "running", "succeeded", "failed"]);
/** A node's delivery: also "skipped" when the node was disabled before it ran the task. */
const cacheTaskNodeState = z.enum(["pending", "running", "succeeded", "failed", "skipped"]);
/** Device class of a prefetch request; mobile only differs for cache keys with deviceType. */
export const prefetchVariant = z.enum(["desktop", "mobile"]);

export const MAX_CACHE_TASK_URLS = 500;
export const MAX_CACHE_TASK_HOSTS = 500;
export const MAX_CACHE_TASK_TAGS = 500;
/** Sites one task purges entirely (site) or by tag (tag). */
const MAX_CACHE_TASK_SITES = 100;
/** URLs a sitemap task prefetches at most (each in every variant). */
export const SITEMAP_MAX_URLS = { min: 1, max: 10_000, default: 1000 } as const;

/**
 * A Cache-Tag value as nodes compare it: trimmed and lowercased (ASCII
 * letters only). Null unless it is 1-128 bytes of printable ASCII
 * (0x20-0x7e) without commas.
 */
export function normalizeCacheTag(raw: string): string | null {
  const tag = raw.trim().replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
  return /^[\x20-\x7e]{1,128}$/.test(tag) && !tag.includes(",") ? tag : null;
}

export const cacheTaskCreateInput = z
  .object({
    type: cacheTaskType,
    /**
     * Absolute URLs (url, prefetch), URL prefixes (prefix) or exactly one
     * sitemap URL (sitemap), one per entry.
     */
    urls: z.array(z.string().trim().min(1).max(2048)).max(MAX_CACHE_TASK_URLS).default([]),
    /** Sites to purge entirely (site) or by tag (tag). */
    siteIds: z.array(uuid).max(MAX_CACHE_TASK_SITES).default([]),
    /** Host names whose every URL is purged (host): no wildcard, no port. */
    hosts: z.array(z.string().trim().min(1).max(253)).max(MAX_CACHE_TASK_HOSTS).default([]),
    /** Cache-Tag values to purge on every site of siteIds (tag); compared in lowercase. */
    tags: z.array(z.string().max(1024)).max(MAX_CACHE_TASK_TAGS).default([]),
    /** Device variants to prefetch (prefetch, sitemap). */
    variants: z.array(prefetchVariant).min(1).max(2).default(["desktop"]),
    /** URLs a sitemap task prefetches at most (sitemap). */
    maxUrls: z
      .number()
      .int()
      .min(SITEMAP_MAX_URLS.min)
      .max(SITEMAP_MAX_URLS.max)
      .default(SITEMAP_MAX_URLS.default),
  })
  .superRefine((task, ctx) => {
    const missing = (path: "urls" | "siteIds" | "hosts" | "tags") =>
      ctx.addIssue({ code: "custom", message: "nothing to do", path: [path] });
    switch (task.type) {
      case "site":
        if (!task.siteIds.length) missing("siteIds");
        break;
      case "host":
        if (!task.hosts.length) missing("hosts");
        break;
      case "tag":
        if (!task.siteIds.length) missing("siteIds");
        if (!task.tags.length) missing("tags");
        break;
      case "sitemap":
        if (task.urls.length !== 1)
          ctx.addIssue({ code: "custom", message: "exactly one sitemap URL", path: ["urls"] });
        break;
      default:
        if (!task.urls.length) missing("urls");
    }
  });

const cacheTaskNode = z.object({
  nodeId: uuid,
  nodeName: z.string(),
  state: cacheTaskNodeState,
  /** The node's text of the outcome (English fallback for unknown codes) ... */
  message: z.string(),
  /** ... and its stable code (taskErrorDefs) with parameters; empty on success. */
  errorCode: z.string(),
  errorParams: errorParams,
  succeeded: z.number().int(),
  failed: z.number().int(),
  finishedAt: isoDateTime.nullable(),
  /** When a missed purge (task_expired, node_disabled) was made up with a whole-site purge. */
  recoveredAt: isoDateTime.nullable(),
});

/** purge_method: a PURGE request a node accepted (createdByName is the node). */
const cacheTaskSource = z.enum(["user", "recovery", "purge_method"]);

export const cacheTask = z.object({
  id: uuid,
  type: cacheTaskType,
  /** What was asked for: URLs, prefixes, site names, hosts, tags or the sitemap URL. */
  targets: z.array(z.string()),
  sites: z.array(z.object({ id: z.string(), name: z.string() })),
  /** Device variants of a prefetch or sitemap task; empty for purges. */
  variants: z.array(prefetchVariant),
  /** URL limit of a sitemap task; null for every other type. */
  maxUrls: z.number().int().nullable(),
  /**
   * pending: no node finished; running: some finished; then succeeded or
   * failed. Skipped (disabled) nodes do not count.
   */
  state: cacheTaskState,
  nodes: z.array(cacheTaskNode),
  /**
   * user: requested in the console or the API; recovery: a whole-site purge
   * the console sent a node that missed purges (offline beyond the delivery
   * window, or disabled).
   */
  source: cacheTaskSource,
  createdByName: z.string(),
  createdAt: isoDateTime,
  finishedAt: isoDateTime.nullable(),
});

export const cacheTaskListInput = z.object({
  siteId: uuid.optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

export const cacheTaskList = z.object({
  items: z.array(cacheTask),
  total: z.number().int(),
});

export const siteListInput = z.object({
  /** Matches the site name, any of its domains or any of its tags. */
  search: z.string().trim().max(100).optional(),
  clusterId: uuid.optional(),
  /** Sites with these tags (`tagIds[]=…`): any of them, or all with tagMatch "all" (omitted: any). */
  tagIds: queryList(uuid).pipe(z.array(uuid).max(MAX_SITE_TAGS)).optional(),
  tagMatch: z.enum(["any", "all"]).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

export const siteList = z.object({
  items: z.array(site),
  total: z.number().int(),
});

export const me = z.object({
  user: z.object({
    id: z.string(),
    name: z.string(),
    email: z.string(),
    twoFactorEnabled: z.boolean(),
  }),
  /**
   * Set when the caller is a service account (then `user` carries its id and
   * name, with no e-mail).
   */
  serviceAccount: z
    .object({ id: z.string(), name: z.string(), scopes: z.array(z.string()) })
    .nullable(),
  /** The caller is the demo account: it can only read. */
  demo: z.boolean(),
});

export type OriginAllowList = z.infer<typeof originAllowList>;
export type SiteCreateInput = z.input<typeof siteCreateInput>;
export type Site = z.infer<typeof site>;
export type SiteDelivery = z.infer<typeof siteDelivery>;
export type SiteLaunch = z.infer<typeof siteLaunch>;
export type DnsPointing = z.infer<typeof dnsPointing>;
export type Cluster = z.infer<typeof cluster>;
export type Node = z.infer<typeof node>;
export type Revision = z.infer<typeof revision>;
export type AnalyticsRange = z.infer<typeof analyticsRange>;
export type TrafficPoint = z.infer<typeof trafficPoint>;
export type TrafficTotals = z.infer<typeof trafficTotals>;
export type Traffic = z.infer<typeof traffic>;
export type TrafficTopItem = z.infer<typeof trafficTopItem>;
export type TrafficBreakdownInput = z.infer<typeof trafficBreakdownInput>;
export type TrafficBreakdown = z.infer<typeof trafficBreakdown>;
export type StarredSite = z.infer<typeof starredSite>;
export type EnrollmentTokenResult = z.infer<typeof enrollmentTokenResult>;
export type EnrollmentTokenStatus = z.infer<typeof enrollmentTokenStatus>;
export type ReleaseSource = z.infer<typeof releaseSource>;
export type ReleaseSourceInput = z.infer<typeof releaseSourceInput>;
export type NodeChannel = z.infer<typeof nodeChannel>;
export type NodeChannelStatus = z.infer<typeof nodeChannelStatus>;
export type NodeChannelState = z.infer<typeof nodeChannelState>;
export type NodeChannelInput = z.infer<typeof nodeChannelInput>;
export type AuditLogEntry = z.infer<typeof auditLogEntry>;
export type NodeGroup = z.infer<typeof nodeGroup>;
export type NodeChannelCheck = z.infer<typeof nodeChannelCheck>;
export type SiteChanges = z.infer<typeof siteChanges>;
export type RollbackPreview = z.infer<typeof rollbackPreview>;
export type AttentionItem = z.infer<typeof attentionItem>;
export type AttentionKind = (typeof ATTENTION_KINDS)[number];
export type RolloutPolicy = z.infer<typeof rolloutPolicy>;
export type ClusterRollout = z.infer<typeof clusterRollout>;
export type RolloutState = z.infer<typeof rolloutState>;
export type RolloutOutcome = z.infer<typeof rolloutOutcome>;
export type Region = z.infer<typeof region>;
export type Me = z.infer<typeof me>;
export type SiteUpdateInput = z.input<typeof siteUpdateInput>;
export type SitePorts = z.infer<typeof sitePorts>;
export type CacheRule = z.infer<typeof cacheRule>;
export type OriginSettings = z.infer<typeof site>["originSettings"];
export type OriginProtocol = z.infer<typeof originProtocol>;
export type ActiveHealthCheck = OriginSettings["activeHealthCheck"];
export type SessionAffinity = OriginSettings["sessionAffinity"];
export type CacheSettings = z.infer<typeof site>["cacheSettings"];
export type ContentSettings = z.infer<typeof site>["contentSettings"];
export type CacheKeyPolicy = CacheSettings["cacheKey"];
export type OriginHealth = z.infer<typeof originHealth>;
export type OriginHealthSource = z.infer<typeof originHealthSource>;
export type CacheTask = z.infer<typeof cacheTask>;
export type CacheTaskType = z.infer<typeof cacheTaskType>;
export type PrefetchVariant = z.infer<typeof prefetchVariant>;
export type CacheTaskState = z.infer<typeof cacheTaskState>;
export type CacheTaskNodeState = z.infer<typeof cacheTaskNodeState>;
export type CacheTaskCreateInput = z.input<typeof cacheTaskCreateInput>;
