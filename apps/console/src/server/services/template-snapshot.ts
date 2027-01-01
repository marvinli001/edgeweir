import { createHash } from "node:crypto";
import {
  SITE_COPY_PARTS,
  type SiteCopyPart,
  type SiteSnapshot,
  STREAM_POLICIES_FEATURE,
  siteSnapshot,
  streamPolicies,
  type TemplatePart,
  type TemplatePreviewRow,
  type TemplateTarget,
  type TemplateTicket,
  WAF_CATALOG_VERSION,
  WAF_CATEGORY_FEATURE,
  WAF_OBSERVE_FEATURE,
} from "@edgeweir/contract";
import { schema } from "@edgeweir/db";
import { asc, eq, inArray } from "drizzle-orm";
import { uncoveredByAll } from "../lib/certificate-names";
import type { AppContext } from "../lib/context";
import { fail } from "../lib/errors";
import { lockIpLists, lockProtectionSettings } from "../lib/locks";
import { assertActiveSupport, assertNodeFeatures, puzzleSupport } from "../lib/node-features";
import { nextUpdatedAt } from "../lib/updated-at";
import type { Actor } from "./audit";
import { additionalCertificateIds, usableCertificates } from "./certificates";
import { providerRow } from "./challenge-providers";
import type { Tx } from "./revisions";
import { applyParts, COPY_PARTS, stableJson } from "./site-copy";
import { findSite } from "./sites";

type Site = typeof schema.site.$inferSelect;
type Bindings = TemplateTarget["bindings"];
type Fields = Record<string, unknown>;
type Rule = { expression: string; listIds: string[]; action?: Fields };
type Risk = TemplateTicket["risks"][number];
export const digest = (value: unknown) =>
  createHash("sha256").update(stableJson(value)).digest("hex");
const names = (s: SiteSnapshot) => Object.keys(s.parts) as TemplatePart[];
export function conflict(): never {
  return fail("TEMPLATE_CONFLICT", "preview or version no longer current");
}
function missing(): never {
  return fail("TEMPLATE_BINDING", "required resource unavailable");
}
const unsafe = (): never => fail("TEMPLATE_UNSAFE", "settings cannot be represented safely");

function slots({ parts: p }: SiteSnapshot) {
  const keys = new Set<string>();
  for (const r of [...(p.cacheRules ?? []), ...(p.rules?.rules ?? [])]) {
    const list = r.expression.split("$")[1];
    if (list) keys.add(list);
  }
  for (const r of p.rules?.rules ?? [])
    if (r.action.kind === "origin") keys.add(r.action.originGroup);
  if (p.accessControl)
    for (const key of [
      ...p.accessControl.siteLists.blockListIds,
      ...p.accessControl.siteLists.allowListIds,
    ])
      keys.add(key);
  for (const stream of p.originSettings?.streamPolicies ?? []) keys.add(stream.host);
  if (p.https && (p.https.forceHttps || p.https.hstsMaxAge || p.https.redirectPort !== 443))
    keys.add("certificate");
  if (p.protection || p.aiCrawl?.challenge === "captcha") keys.add("provider");
  return [...keys].map((key) => ({
    key,
    kind: key.startsWith("list")
      ? ("ipList" as const)
      : key.startsWith("group")
        ? ("originGroup" as const)
        : key.startsWith("domain")
          ? ("domain" as const)
          : key === "provider"
            ? ("provider" as const)
            : ("certificate" as const),
  }));
}

function requiredFeatures(p: SiteSnapshot["parts"]) {
  const f = new Set<string>();
  if (p.originSettings?.streamPolicies.length) f.add(STREAM_POLICIES_FEATURE);
  if (p.waf?.categoryPolicy) {
    f.add(WAF_CATEGORY_FEATURE);
    if (Object.values(p.waf.categoryPolicy.overrides).includes("observe"))
      f.add(WAF_OBSERVE_FEATURE);
  }
  if (p.logs?.sampleRate) f.add("access-logs-v1");
  if (p.logs?.logJa4) f.add("ja4-v1");
  if (p.https?.http3) f.add("http3-v1");
  if (p.https?.forceHttps || p.https?.hstsMaxAge) f.add("tls-v1");
  if (p.rules?.rules.some((r) => r.enabled)) f.add("rules-v1");
  if (p.rules?.rules.some((r) => r.enabled && r.action.kind === "close")) f.add("waf-v2");
  if (p.cacheRules?.some((r) => r.browserTtlSeconds || r.expression.startsWith("ip.src")))
    f.add("rules-v2");
  if (p.errorPages?.pages.some((r) => r.template.includes("{{path}}"))) f.add("rules-v3");
  if (p.protection?.underAttack || p.protection?.cc?.enabled) f.add("challenge-v1");
  if (p.protection?.failureBanEnabled || p.protection?.allowVerifiedBots) f.add("challenge-v2");
  if (p.protection?.underAttackChallenge === "managed") f.add("challenge-v3");
  if (p.compression?.brotli) f.add("brotli-v1");
  if (p.compression?.zstd) f.add("zstd-v1");
  if (p.waf && p.waf.mode !== "off") f.add("modsecurity-v1");
  if (p.originSettings?.protocol === "http2") f.add("origin-http2-v1");
  if (p.imageConvert?.enabled) f.add("image-convert-v1");
  if (p.markdown?.enabled) f.add("markdown-v1");
  if (
    p.aiCrawl &&
    (p.aiCrawl.robots.managed ||
      Object.keys(p.aiCrawl.crawlers).length ||
      Object.keys(p.aiCrawl.operators).length ||
      p.aiCrawl.impersonators)
  )
    f.add("ai-crawlers-v1");
  if (p.bulkRedirects?.length || p.rules?.rules.some((r) => r.action.kind === "origin"))
    f.add("rules-v2");
  if (p.errorPages?.pages.length) f.add("error-pages-v1");
  if (
    p.accessControl &&
    (p.accessControl.siteLists.blockListIds.length || p.accessControl.siteLists.allowListIds.length)
  )
    f.add("access-control-v1");
  if (
    p.compression?.gzipLevel ||
    p.compression?.compressMaxLength ||
    p.cacheRules?.some((r) => r.cacheSetCookie) ||
    p.cacheKey?.cacheKey.query === "exclude" ||
    (p.originSettings && (p.originSettings.tries !== 3 || !p.originSettings.statusRetry)) ||
    p.errorPages?.pages.some(
      (r) =>
        r.redirectUrl || r.responseStatus || ![403, 429, 502, 503, 504].includes(Number(r.status)),
    )
  )
    f.add("site-content-v1");
  if (p.logs?.logPeer || p.logs?.logQuery || p.logs?.logBlocked) f.add("access-logs-v2");
  return [...f].sort();
}
export function describe(snapshot: SiteSnapshot) {
  return {
    snapshot,
    slots: slots(snapshot),
    digest: digest(snapshot),
    requiredFeatures: requiredFeatures(snapshot.parts),
  };
}

async function origins(tx: Tx, siteId: string) {
  return tx
    .select({ id: schema.origin.id, group: schema.origin.groupName })
    .from(schema.origin)
    .innerJoin(schema.originPool, eq(schema.originPool.id, schema.origin.poolId))
    .where(eq(schema.originPool.siteId, siteId))
    .orderBy(asc(schema.origin.id));
}

async function domains(tx: Tx, id: string) {
  const rows = await tx
    .select({
      id: schema.siteDomain.id,
      name: schema.siteDomain.name,
      kind: schema.siteDomain.kind,
    })
    .from(schema.siteDomain)
    .where(eq(schema.siteDomain.siteId, id));
  return rows.filter((r) => r.kind === "exact").map(({ id, name }) => ({ id, name }));
}
export function templateResources(app: AppContext, id: string) {
  return app.db.transaction(async (tx) => {
    await findSite(tx, id);
    const lists = await tx
      .select({ id: schema.ipList.id, name: schema.ipList.name })
      .from(schema.ipList)
      .orderBy(asc(schema.ipList.name));
    const groups = await origins(tx, id);
    return {
      lists,
      domains: await domains(tx, id),
      groups: groups.filter(
        (r, i) => r.group && groups.findIndex((other) => other.group === r.group) === i,
      ),
    };
  });
}

const listCondition = /^ip\.src in \$([a-zA-Z_][a-zA-Z0-9_]{0,63})$/;
function projectRule(
  row: Rule,
  bind: (key: string, id: string) => string,
  groups: Awaited<ReturnType<typeof origins>>,
) {
  let expression = row.expression;
  if (listCondition.test(expression)) {
    const [id] = row.listIds;
    if (!id || row.listIds.length !== 1) return null;
    expression = "ip.src in $" + bind("list", id);
  } else if (row.listIds.length) return null;
  const { listIds: _ids, ...fields } = row;
  if (row.action?.kind === "origin") {
    const origin = groups.find((o) => o.group && o.group === row.action?.originGroup);
    if (!origin) return null;
    return {
      ...fields,
      expression,
      action: { ...row.action, originGroup: bind("group", origin.id) },
    };
  }
  return { ...fields, expression };
}

// Every persisted pre-image goes through the same allowlist as public exports.
async function capture(tx: Tx, app: AppContext, site: Site, selected: SiteCopyPart[]) {
  const snapshot: SiteSnapshot = { schemaVersion: 1, parts: {} };
  const bindings: Bindings = [];
  const raw = new Map<TemplatePart, Fields>();
  const excluded: { part: SiteCopyPart; reason: "credentials" | "unsafe" | "managed" }[] = [];
  const bind = (kind: string, value: string) => {
    const key = bindings.find((b) => b.value === value && b.key.startsWith(kind))?.key;
    if (key) return key;
    const next =
      kind +
      (bindings.filter((b) => b.key.startsWith(kind)).length + 1) +
      (kind === "domain" ? ".invalid" : "");
    bindings.push({ key: next, value });
    return next;
  };
  for (const part of SITE_COPY_PARTS) {
    if (!selected.includes(part)) continue;
    if (part === "authRules") {
      excluded.push({ part, reason: "credentials" });
      continue;
    }
    const v = (await COPY_PARTS[part].read(tx, site, {
      masterKey: app.masterKey,
      bindStreamDomains: true,
    })) as Fields;
    raw.set(part, v);
    const start = bindings.length;
    let safe: unknown = v;
    switch (part) {
      case "rules": {
        const rows = v.rules as (Rule & { name: string })[];
        if (rows.some((r) => r.name.startsWith("EW-HTTP-v1/"))) {
          excluded.push({ part, reason: "managed" });
          continue;
        }
        const groups = await origins(tx, site.id);
        safe = {
          rulesBodyLimit: v.rulesBodyLimit,
          rules: rows.map((r) => projectRule(r, bind, groups)),
        };
        break;
      }
      case "cacheRules":
        safe = (
          v as unknown as (Rule & {
            pathPrefixes: string[];
            paths: string[];
            extensions: string[];
          })[]
        ).map(({ pathPrefixes, paths, extensions, ...r }) =>
          pathPrefixes.length || paths.length || extensions.length
            ? null
            : projectRule(r, bind, []),
        );
        break;
      case "accessControl": {
        const lists = v.siteLists as { blockListIds: string[]; allowListIds: string[] };
        const map = (id: string) => bind("list", id);
        safe = {
          siteLists: {
            blockListIds: lists.blockListIds.map(map),
            allowListIds: lists.allowListIds.map(map),
          },
        };
        break;
      }
      case "cacheKey": {
        const { headers: _headers, cookies: _cookies, ...cacheKey } = v.cacheKey as Fields;
        safe = { cacheKey, rangeSlice: v.rangeSlice };
        break;
      }
      case "https":
      case "protection":
      case "originSettings":
      case "logs":
      case "waf":
      case "aiCrawl": {
        const keys = Object.keys(siteSnapshot.shape.parts.shape[part].unwrap().shape);
        const fields = Object.fromEntries(keys.map((k) => [k, v[k]]));
        if (part === "originSettings") {
          const hosts = await domains(tx, site.id);
          const streams = streamPolicies.safeParse(v.streamPolicies);
          fields.streamPolicies = streams.success
            ? streams.data.map((stream) => {
                const host = hosts.find((d) => d.name === stream.host);
                return host ? { ...stream, host: bind("domain", host.id) } : null;
              })
            : null;
        }
        safe = fields;
        break;
      }
    }
    const result = siteSnapshot.safeParse({ schemaVersion: 1, parts: { [part]: safe } });
    if (!result.success) {
      bindings.length = start;
      excluded.push({ part, reason: "unsafe" });
      continue;
    }
    Object.assign(snapshot.parts, result.data.parts);
  }
  for (const slot of slots(snapshot))
    if (slot.kind === "certificate" || slot.kind === "provider")
      bindings.push({ key: slot.key, value: "current" });
  return { snapshot, bindings, raw, excluded };
}

export async function exportSnapshot(
  app: AppContext,
  input: { siteId: string; parts: SiteCopyPart[] },
) {
  return app.db.transaction(async (tx) => {
    const site = await findSite(tx, input.siteId, true);
    const { snapshot, excluded } = await capture(tx, app, site, input.parts);
    return { ...describe(snapshot), excluded };
  });
}

async function resolve(
  tx: Tx,
  app: AppContext,
  site: Site,
  snapshot: SiteSnapshot,
  bindings: Bindings,
) {
  const expected = slots(snapshot);
  const values = new Map(bindings.map((b) => [b.key, b.value]));
  if (bindings.length !== expected.length || expected.some((s) => !values.has(s.key))) missing();
  const listIds = expected.filter((s) => s.kind === "ipList").map((s) => values.get(s.key) ?? "");
  if (listIds.includes("current") || new Set(listIds).size !== listIds.length) missing();
  const lists = listIds.length
    ? await tx
        .select()
        .from(schema.ipList)
        .where(inArray(schema.ipList.id, listIds))
        .orderBy(asc(schema.ipList.id))
        .for("share")
    : [];
  const groups = expected.some((s) => s.kind === "originGroup") ? await origins(tx, site.id) : [];
  const hosts = expected.some((s) => s.kind === "domain") ? await domains(tx, site.id) : [];
  const resources = new Map<string, { id: string; name: string }>();
  const policy: unknown[] = [lists];
  for (const { key, kind } of expected) {
    const id = values.get(key);
    if (kind === "ipList") {
      const row = lists.find((r) => r.id === id);
      if (!row || !/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(row.name)) missing();
      resources.set(key, row);
    } else if (kind === "originGroup") {
      const origin = groups.find((o) => o.id === id);
      if (!origin?.group) missing();
      resources.set(key, { id: origin.id, name: origin.group });
      policy.push(origin);
    } else if (kind === "domain") {
      const host = hosts.find((d) => d.id === id);
      if (!host) missing();
      resources.set(key, host);
      policy.push(host);
    } else if (kind === "certificate") {
      if (id !== "current" || !site.certificateId) missing();
      const certs = await usableCertificates(tx, app, [
        site.certificateId,
        ...(await additionalCertificateIds(tx, site.id)),
      ]);
      const names = await tx
        .select({ name: schema.siteDomain.name, kind: schema.siteDomain.kind })
        .from(schema.siteDomain)
        .where(eq(schema.siteDomain.siteId, site.id))
        .orderBy(asc(schema.siteDomain.id));
      if (
        uncoveredByAll(
          certs.map((c) => c.chainPem),
          names,
        ).length
      )
        missing();
      policy.push(
        names,
        certs.map((c) => [c.id, c.fingerprint]),
      );
    } else {
      if (id !== "current") missing();
      const [row] = await tx
        .select({ choice: schema.siteProtection.interactiveProvider })
        .from(schema.siteProtection)
        .where(eq(schema.siteProtection.siteId, site.id));
      const choice = row?.choice ?? "global";
      const provider =
        choice === "builtin"
          ? undefined
          : await providerRow(tx, choice === "site" ? site.id : null, true);
      if (
        (choice === "site" && !provider) ||
        (provider && provider.kind !== "builtin" && !provider.secretEnvelope)
      )
        missing();
      if (provider?.kind === "builtin" && provider.builtinKind !== "image")
        await puzzleSupport(tx, [site.clusterId], true);
      policy.push([choice, provider?.id, provider?.updatedAt]);
    }
  }
  const resource = (key: string) => resources.get(key) ?? missing();
  const condition = (expression: string) => {
    const key = listCondition.exec(expression)?.[1];
    if (!key) return { expression, listIds: [] };
    const list = resource(key);
    return { expression: "ip.src in $" + list.name, listIds: [list.id] };
  };
  return { policy, resource, condition };
}

function materialize(
  snapshot: SiteSnapshot,
  current: Map<TemplatePart, Fields>,
  resolved: Awaited<ReturnType<typeof resolve>>,
) {
  const result = new Map<SiteCopyPart, unknown>();
  const { resource, condition } = resolved;
  const p = snapshot.parts;
  for (const part of names(snapshot)) {
    const old = current.get(part) ?? unsafe();
    let next: unknown = { ...old, ...p[part] };
    if (part === "originSettings" && p.originSettings) {
      const bound = p.originSettings.streamPolicies.map((r) => ({
        ...r,
        host: resource(r.host).name,
      }));
      if (!streamPolicies.safeParse(bound).success) missing();
      next = { ...old, ...p.originSettings, streamPolicies: bound };
    }
    if (part === "cacheRules")
      next = p.cacheRules?.map((r) => ({
        ...r,
        ...condition(r.expression),
        paths: [],
        pathPrefixes: [],
        extensions: [],
      }));
    if (part === "bulkRedirects") next = p.bulkRedirects;
    if (part === "rules" && p.rules)
      next = {
        ...p.rules,
        rules: p.rules.rules.map((r) => ({
          ...r,
          ...condition(r.expression),
          action:
            r.action.kind === "origin"
              ? { ...r.action, originGroup: resource(r.action.originGroup).name }
              : r.action,
        })),
      };
    if (part === "cacheKey" && p.cacheKey)
      next = { ...p.cacheKey, cacheKey: { ...(old.cacheKey as Fields), ...p.cacheKey.cacheKey } };
    if (part === "accessControl" && p.accessControl) {
      const ids = (keys: string[]) => keys.map((k) => resource(k).id);
      const lists = p.accessControl.siteLists;
      next = {
        ...old,
        siteLists: { blockListIds: ids(lists.blockListIds), allowListIds: ids(lists.allowListIds) },
      };
    }
    result.set(part, next);
  }
  return result;
}

type Image = { snapshot: SiteSnapshot; bindings: Bindings };
type Conflict = { part: TemplatePart; before: string; after: string; current: string };
export type Undo = { before: Image; after: Image; changed: TemplatePart[]; conflicts?: Conflict[] };
export class RestoreConflict {
  constructor(readonly conflicts: Conflict[]) {}
}
function view(image: Image, part: TemplatePart) {
  const snapshot: SiteSnapshot = {
    schemaVersion: 1,
    parts: { [part]: image.snapshot.parts[part] },
  };
  // Numbering is snapshot-local. Other parts may have allocated earlier slots.
  const dependencies = slots(snapshot);
  const resources = dependencies.map((s) => image.bindings.find((b) => b.key === s.key)?.value);
  const value = snapshot.parts[part];
  if (!dependencies.length) return { value, resources };
  const position = (key: string) => dependencies.findIndex((s) => s.key === key) + 1;
  const normalize = (expression: string) =>
    expression.replace(/\$(list[0-9]+)$/, (_, key: string) => "$list" + position(key));
  if (snapshot.parts.cacheRules)
    return {
      value: snapshot.parts.cacheRules.map((r) => ({ ...r, expression: normalize(r.expression) })),
      resources,
    };
  if (snapshot.parts.rules)
    return {
      value: {
        ...snapshot.parts.rules,
        rules: snapshot.parts.rules.rules.map((r) => ({
          ...r,
          expression: normalize(r.expression),
          action:
            r.action.kind === "origin"
              ? { ...r.action, originGroup: "group" + position(r.action.originGroup) }
              : r.action,
        })),
      },
      resources,
    };
  if (snapshot.parts.accessControl) {
    const lists = snapshot.parts.accessControl.siteLists;
    const local = (key: string) => "list" + position(key);
    return {
      value: {
        siteLists: {
          blockListIds: lists.blockListIds.map(local),
          allowListIds: lists.allowListIds.map(local),
        },
      },
      resources,
    };
  }
  return { value, resources };
}

function removesEntries(a: unknown, b: unknown): boolean {
  if (Array.isArray(a)) return Array.isArray(b) && b.length < a.length;
  if (a && typeof a === "object" && b === null) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  return Object.entries(a).some(([k, v]) => !(k in b) || removesEntries(v, (b as Fields)[k]));
}

// A replacement can remove entries even when the new list has the same length.
function entries(image: Image, part: TemplatePart) {
  const p = image.snapshot.parts;
  const rows = new Map<string, string>();
  const bindings = new Map(image.bindings.map(({ key, value }) => [key, value]));
  const add = (key: unknown, value: unknown) => rows.set(stableJson(key), stableJson(value));
  if (part === "bulkRedirects") {
    for (const r of p.bulkRedirects ?? []) add(r.source, r);
  } else if (part === "errorPages") {
    for (const r of p.errorPages?.pages ?? []) add(r.status, r);
  } else if (part === "accessControl" && p.accessControl) {
    for (const [side, keys] of Object.entries(p.accessControl.siteLists))
      for (const key of keys) add([side, bindings.get(key)], true);
  } else if (part === "cacheRules" || part === "rules") {
    const counts = new Map<string, number>();
    const rules = part === "cacheRules" ? p.cacheRules : p.rules?.rules;
    for (const r of rules ?? []) {
      const expression = r.expression.replace(
        /\$(list\d+)$/,
        (_, k: string) => "$" + bindings.get(k),
      );
      if ("priority" in r) add(r.priority, { ...r, expression });
      else {
        const key = stableJson([r.phase, r.name]);
        const index = counts.get(key) ?? 0;
        counts.set(key, index + 1);
        const action =
          r.action.kind === "origin"
            ? { ...r.action, originGroup: bindings.get(r.action.originGroup) }
            : r.action;
        add([key, index], { ...r, expression, action });
      }
    }
  } else if (part === "originSettings") {
    for (const { host, path, pathPrefix, methods, ...settings } of p.originSettings
      ?.streamPolicies ?? [])
      add([bindings.get(host), path, pathPrefix, methods.toSorted()], settings);
  }
  return rows;
}

function diff(before: Image, after: Image, changed: TemplatePart[]) {
  const risks = new Set<Risk>();
  const changes: TemplatePreviewRow["changes"] = [];
  for (const part of changed) {
    const a = view(before, part),
      b = view(after, part);
    const left = entries(before, part),
      right = entries(after, part);
    const common = [...left.keys()].filter((k) => right.has(k));
    const modified = common.filter((k) => left.get(k) !== right.get(k)).length;
    const added = right.size - common.length,
      removed = left.size - common.length;
    changes.push({
      part,
      before: stableJson(a),
      after: stableJson(b),
      added,
      removed,
      modified: modified || (!added && !removed ? 1 : 0),
    });
    if (removed || removesEntries(a.value, b.value)) risks.add("clear");
    if (part === "https" && after.snapshot.parts.https?.hstsMaxAge) risks.add("hsts");
    if (part === "cacheKey" && !after.snapshot.parts.cacheKey?.cacheKey.includeHost)
      risks.add("host");
    if (part === "logs") risks.add("logs");
    if (["accessControl", "rules", "protection", "waf", "aiCrawl"].includes(part))
      risks.add("access");
  }
  return { risks: [...risks], changes };
}

export async function stage(
  tx: Tx,
  app: AppContext,
  actor: Actor,
  snapshot: SiteSnapshot,
  target: TemplateTarget,
  expected?: string,
  undo?: Undo,
) {
  if (snapshot.parts.protection || snapshot.parts.aiCrawl)
    await lockProtectionSettings(tx, "shared");
  if (snapshot.parts.accessControl || snapshot.parts.cacheRules || snapshot.parts.rules)
    await lockIpLists(tx);
  const site = await findSite(tx, target.siteId, true);
  if (!site.enabled) fail("TEMPLATE_INACTIVE", "site is disabled");
  const selected = undo?.changed ?? names(snapshot);
  const current = await capture(tx, app, site, selected);
  if (current.excluded.length) return undo ? conflict() : unsafe();
  const before = { snapshot: current.snapshot, bindings: current.bindings };
  if (undo) {
    const conflicts: Conflict[] = [];
    const pending = selected.filter((part) => {
      const now = stableJson(view(before, part));
      const original = stableJson(view(undo.before, part));
      if (now === original) return false;
      const applied = stableJson(view(undo.after, part));
      if (now !== applied) conflicts.push({ part, before: original, after: applied, current: now });
      return true;
    });
    if (conflicts.length) throw new RestoreConflict(conflicts);
    snapshot = {
      schemaVersion: 1,
      parts: Object.fromEntries(pending.map((k) => [k, undo.before.snapshot.parts[k]])),
    };
    const keys = slots(snapshot).map((s) => s.key);
    target = {
      siteId: site.id,
      bindings: undo.before.bindings.filter((b) => keys.includes(b.key)),
    };
  }
  if (snapshot.parts.originSettings?.streamPolicies.length)
    await assertActiveSupport(tx, site.clusterId);
  const policy = snapshot.parts.waf?.categoryPolicy;
  if (policy && policy.catalogVersion !== WAF_CATALOG_VERSION)
    fail("WAF_CATALOG_MISMATCH", "Reload the WAF catalog");
  const resolved = await resolve(tx, app, site, snapshot, target.bindings);
  const revision = digest([site.clusterId, site.updatedAt, before, resolved.policy]);
  if (expected && expected !== revision) conflict();
  await assertNodeFeatures(
    tx,
    [site.clusterId],
    requiredFeatures(snapshot.parts),
    "unsupported template settings",
  );
  const values = materialize(snapshot, current.raw, resolved);
  const result = await applyParts(tx, site.id, values, {
    actor,
    masterKey: app.masterKey,
    bindStreamDomains: true,
  });
  const changed = result.filter((r) => r.changed).map((r) => r.part as TemplatePart);
  if (changed.length)
    await tx
      .update(schema.site)
      .set({ updatedAt: nextUpdatedAt(site.updatedAt) })
      .where(eq(schema.site.id, site.id));
  const saved = await capture(tx, app, await findSite(tx, site.id), selected);
  if (saved.excluded.length) unsafe();
  const after = { snapshot: saved.snapshot, bindings: saved.bindings };
  return { site, revision, undo: { before, after, changed }, ...diff(before, after, changed) };
}
