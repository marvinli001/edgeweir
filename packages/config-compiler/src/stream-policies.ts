import { type ApiSecuritySettings, type StreamConflict, segmentPrefix } from "@edgeweir/contract";
import {
  CacheAction,
  DomainMatch,
  type EdgeRule,
  type Site,
  type StreamPolicy,
} from "@edgeweir/proto";
import { structuredCacheMatch } from "@edgeweir/rule-engine";
import type { ExtensionModel } from "./models";
import { rulesReadBody } from "./site";

export class StreamPolicyConflict extends Error {
  constructor(readonly conflict: StreamConflict) {
    super("Stream policy conflicts with site configuration");
  }
}

function cacheOverlap(p: StreamPolicy, rule: Site["cacheRules"][number]) {
  if (rule.action !== CacheAction.CACHE || !p.methods.some((m) => m === "GET" || m === "HEAD"))
    return false;
  const match = rule.match;
  // Arbitrary expressions cannot in general be proved disjoint.
  if (!match || match.condition) return true;
  if (p.path) return structuredCacheMatch(match, p.path);
  if (match.paths.length)
    return match.paths.some(
      (path) => segmentPrefix(p.pathPrefix, path) && structuredCacheMatch(match, path),
    );
  return (
    !match.pathPrefixes.length ||
    match.pathPrefixes.some(
      (prefix) => p.pathPrefix.startsWith(prefix) || segmentPrefix(p.pathPrefix, prefix),
    )
  );
}

// API security uses parameterized paths and raw prefixes on the original request.
function apiOverlap(p: StreamPolicy, template: string, prefix: boolean) {
  const parts = template.split("/");
  const path = (p.path || p.pathPrefix).split("/");
  if (!p.path && p.pathPrefix === "/") return true;
  if (p.path && parts.length > path.length) return false;
  if (!prefix && (parts.length < path.length || (p.path && parts.length !== path.length)))
    return false;
  return parts.every((part, i) => {
    const value = path[i];
    if (value === undefined) return true;
    if (part.startsWith("{")) return !!value;
    return prefix && i === parts.length - 1 ? value.startsWith(part) : value === part;
  });
}

export function streamConflicts(
  site: Site,
  platform: EdgeRule[],
  extensions: ExtensionModel[] = [],
): StreamConflict[] {
  const policies = site.originPool?.streamPolicies;
  if (!policies?.length) return [];
  const conflicts: StreamConflict[] = [];
  const rules = [...platform, ...site.rules];
  const bodyRules = rules.filter((rule) => rulesReadBody([rule]));
  const rewritten = rules.some((rule) => rule.action?.kind === "rewrite");
  const api: ApiSecuritySettings | undefined = site.apiSecurityJson
    ? JSON.parse(site.apiSecurityJson)
    : undefined;
  for (const [policy, p] of policies.entries()) {
    const add = (field: string, source: string) => conflicts.push({ policy, field, source });
    if (
      !site.domains.some(
        (d) => !d.wildcard && d.match === DomainMatch.UNSPECIFIED && d.name === p.host,
      )
    )
      add("host", "domains");
    if (!p.requestBuffering) {
      if (site.waf?.requestBodyLimit) add("requestBuffering", "waf.requestBodyLimit");
      for (const rule of bodyRules)
        add(
          "requestBuffering",
          `${platform.includes(rule) ? "platformRules" : "rules"}.${rule.id}`,
        );
      if (
        api &&
        api.graphql.mode !== "off" &&
        (rewritten || api.graphql.pathPrefixes.some((path) => apiOverlap(p, path, true)))
      )
        add("requestBuffering", "apiSecurity.graphql");
      if (api && api.schema.mode !== "off") {
        const index = api.schema.endpoints.findIndex(
          (e) => p.methods.includes(e.method) && (rewritten || apiOverlap(p, e.path, false)),
        );
        if (index !== -1) add("requestBuffering", `apiSecurity.schema.endpoints.${index}`);
      }
    }
    if (p.bypassCache) {
      for (const rule of site.cacheRules) {
        if (
          cacheOverlap(p, rule) ||
          (rewritten &&
            rule.action === CacheAction.CACHE &&
            p.methods.some((m) => m === "GET" || m === "HEAD"))
        )
          add("bypassCache", `cacheRules.${rule.id}`);
      }
    }
    for (const ext of extensions) {
      if (!ext.enabled || !site.extensions.some((e) => e.id === ext.id)) continue;
      if (!p.requestBuffering && ext.capabilities?.includes("request_body"))
        add("requestBuffering", `extensions.${ext.id}`);
      if (!p.responseBuffering && ext.capabilities?.includes("body_rewrite"))
        add("responseBuffering", `extensions.${ext.id}`);
    }
    if (site.extensions.some((e) => e.id === "_cache_only")) add("bypassCache", "cacheGuard");
  }
  return conflicts;
}
