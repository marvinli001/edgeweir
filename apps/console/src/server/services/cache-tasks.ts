import {
  type CacheTask,
  type CacheTaskNodeState,
  type CacheTaskState,
  type CacheTaskType,
  type cacheTaskCreateInput,
  type DomainKind,
  hostMatcher,
  hostName,
  inPatternOrder,
  matchHost,
  normalizeCacheTag,
  PREFETCH_V2_FEATURE,
  type PrefetchVariant,
  PURGE_TAG_FEATURE,
  prefetchVariant,
  SITEMAP_MAX_URLS,
} from "@edgeweir/contract";
import { type Database, schema } from "@edgeweir/db";
import {
  and,
  arrayContains,
  asc,
  count,
  desc,
  eq,
  gt,
  inArray,
  isNull,
  lt,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import type * as z from "zod";
import { readCacheKey } from "../lib/cache-key";
import { fail } from "../lib/errors";
import { TASKS_CHANNEL } from "../lib/events";
import { lockPurgeMethod } from "../lib/locks";
import { cleanErrorCode, cleanErrorParams, taskError } from "../lib/node-errors";
import { assertNodeFeatures } from "../lib/node-features";
import { deleteInBatches } from "../lib/retention";
import { assertServing } from "../lib/site-state";
import { type Actor, recordAudit, systemActor } from "./audit";
import { type Executor, publisher } from "./revisions";
// Pattern domains run with V8's linear fallback (resolveHosts).
import "../lib/regexp-engine";

type CreateInput = z.output<typeof cacheTaskCreateInput>;
/** The parsed input; the fields added with host, tag and sitemap tasks may be omitted. */
type CacheTaskCreate = Omit<CreateInput, "hosts" | "tags" | "variants" | "maxUrls"> &
  Partial<Pick<CreateInput, "hosts" | "tags" | "variants" | "maxUrls">>;
type TaskRow = typeof schema.cacheTask.$inferSelect;
type TaskNodeRow = typeof schema.cacheTaskNode.$inferSelect;

/** Undelivered tasks are handed out for as long as purged objects may live on a node. */
const CACHE_TASK_TTL_MS = 7 * 24 * 3600 * 1000;
/** A task handed out without a result is handed out again after this long. */
const CACHE_TASK_REDISPATCH_MS = 5 * 60 * 1000;
/** Tasks are kept this long, as alert events and hourly traffic (see pruneCacheTasks). */
export const CACHE_TASK_RETENTION_MS = 90 * 24 * 3600 * 1000;

/**
 * One unit of work for the nodes of `clusterId`. Purge items carry the
 * normalized host, path and raw query (host: the host only, tag: the tag);
 * prefetch and sitemap items the absolute URL and the requested variants.
 */
export interface CacheTaskItem {
  siteId: string;
  clusterId: string;
  type: CacheTaskType;
  host: string;
  path: string;
  query: string;
  url: string;
  /** tag: the normalized Cache-Tag value. */
  tag?: string;
  /** prefetch and sitemap: the requested device variants (absent before G4: desktop). */
  variants?: PrefetchVariant[];
  /** sitemap: URLs to prefetch at most. */
  maxUrls?: number;
}

interface ParsedTarget {
  input: string;
  host: string;
  path: string;
  query: string;
  url: string;
}

/**
 * Parses an absolute http(s) URL. Prefixes must not carry a query string;
 * the fragment is dropped. The path keeps the percent-encoding of the WHATWG
 * URL parser, which is what nodes see in the request line (nodes compare
 * queries percent-decoded). The host must be a host name: a pattern such as
 * "*.example.com" matches no request, so a purge of it would do nothing.
 */
function parseTarget(input: string, type: CacheTaskType): ParsedTarget | null {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!hostName.safeParse(host).success) return null;
  if (type === "prefix" && url.search) return null;
  url.hash = "";
  return {
    input,
    host,
    path: url.pathname,
    query: url.search.replace(/^\?/, ""),
    url: url.toString(),
  };
}

/** The variants in a stable order (desktop first), without duplicates. */
const orderedVariants = (variants: readonly PrefetchVariant[]) =>
  prefetchVariant.options.filter((variant) => variants.includes(variant));

/** Normalizes the tags of a tag purge; invalid ones fail with CACHE_TASK_TAG_INVALID. */
function normalizeTags(raw: string[]): string[] {
  const tags: string[] = [];
  const invalid: string[] = [];
  for (const value of raw) {
    const tag = normalizeCacheTag(value);
    if (tag === null) invalid.push(value);
    else if (!tags.includes(tag)) tags.push(tag);
  }
  if (invalid.length) {
    const list = invalid.slice(0, 5).join(", ");
    fail("CACHE_TASK_TAG_INVALID", `invalid cache tag: ${list}`, { tags: list });
  }
  return tags;
}

/** Normalizes the hosts of a host purge (lowercase, no trailing dot); invalid ones fail. */
function normalizeHosts(raw: string[]): string[] {
  const hosts: string[] = [];
  const invalid: string[] = [];
  for (const value of raw) {
    const parsed = hostName.safeParse(value.trim().replace(/\.$/, ""));
    if (!parsed.success) invalid.push(value);
    else if (!hosts.includes(parsed.data)) hosts.push(parsed.data);
  }
  if (invalid.length) {
    const list = invalid.slice(0, 5).join(", ");
    fail("CACHE_TASK_HOST_INVALID", `invalid host: ${list}`, { hosts: list });
  }
  return hosts;
}

/**
 * Refuses a task some active node of the affected clusters cannot run
 * (NODE_CAPABILITY_REQUIRED), the operator's tasks too: unlike
 * configuration features, an old node cannot run such a task at all.
 */
async function assertTaskFeatures(tx: Executor, clusterIds: string[], features: string[]) {
  await assertNodeFeatures(tx, clusterIds, features, "cluster nodes cannot run this task");
}

/**
 * Maps host names to the sites that serve them as the nodes route: in
 * each cluster, among its enabled sites, by precedence (exact, `*.` over
 * the parent, the longest `.` suffix, then patterns in the nodes' order,
 * inPatternOrder); one site per cluster that serves the host. A host only
 * a disabled site names maps to that site (SITE_DISABLED for the caller),
 * as nodes give it the disabled page only when no enabled site matches.
 *
 * With `single` (tasks that make nodes fetch from origins: prefetches and
 * sitemaps) one cluster only: the one whose site comes first by the same
 * precedence over the sites of every cluster, disabled ones included, and
 * in it the site its nodes route the host to (that disabled site when no
 * enabled one there matches). A broad suffix or pattern domain of another
 * cluster must not send its nodes to that site's origins, not even while
 * the host's own site is disabled (a purge there only purges too much).
 */
export async function resolveHosts(db: Executor, hosts: string[], { single = false } = {}) {
  const ancestors = [
    ...new Set(
      hosts.flatMap((host) => {
        const out: string[] = [];
        for (let dot = host.indexOf("."); dot > 0; dot = host.indexOf(".", dot + 1))
          out.push(host.slice(dot + 1));
        return out;
      }),
    ),
  ];
  const rows = await db
    .select({
      name: schema.siteDomain.name,
      kind: schema.siteDomain.kind,
      domainId: schema.siteDomain.id,
      domainCreatedAt: schema.siteDomain.createdAt,
      siteId: schema.site.id,
      siteName: schema.site.name,
      clusterId: schema.site.clusterId,
      enabled: schema.site.enabled,
      siteCreatedAt: schema.site.createdAt,
    })
    .from(schema.siteDomain)
    .innerJoin(schema.site, eq(schema.site.id, schema.siteDomain.siteId))
    .where(
      or(
        and(inArray(schema.siteDomain.name, hosts), eq(schema.siteDomain.kind, "exact")),
        ancestors.length
          ? and(
              inArray(schema.siteDomain.name, ancestors),
              inArray(schema.siteDomain.kind, ["wildcard", "suffix"]),
            )
          : undefined,
        eq(schema.siteDomain.kind, "regex"),
      ),
    )
    // Each site's domains in its domain order (the compiler's).
    .orderBy(asc(schema.site.id), asc(schema.siteDomain.createdAt), asc(schema.siteDomain.name));
  type Row = (typeof rows)[number];
  const matcherOf = (list: Row[]) =>
    hostMatcher(
      inPatternOrder(
        list.map((row) => ({
          kind: row.kind as DomainKind,
          name: row.name,
          value: row,
          siteId: row.siteId,
          siteCreatedMs: row.siteCreatedAt.getTime(),
        })),
      ),
    );
  const clusters = new Map<string, Row[]>();
  for (const row of rows)
    if (row.enabled) clusters.set(row.clusterId, [...(clusters.get(row.clusterId) ?? []), row]);
  const enabled = new Map([...clusters].map(([id, list]) => [id, matcherOf(list)]));
  const resolved = new Map<string, Row[]>();
  if (single) {
    // A name in one form belongs to one site, enabled or not: it picks the cluster.
    const owners = matcherOf(rows);
    for (const host of hosts) {
      const owner = matchHost(owners, host);
      if (!owner) continue;
      const cluster = enabled.get(owner.clusterId);
      resolved.set(host, [(cluster && matchHost(cluster, host)) ?? owner]);
    }
    return resolved;
  }
  const disabled = matcherOf(rows.filter((row) => !row.enabled));
  for (const host of hosts) {
    const served = [...enabled.values()]
      .map((m) => matchHost(m, host))
      .filter((row) => row !== undefined);
    const offline = served.length ? undefined : matchHost(disabled, host);
    if (served.length) resolved.set(host, served);
    else if (offline) resolved.set(host, [offline]);
  }
  return resolved;
}

/** English text of a delivery skipped because its node was disabled (code node_disabled). */
const NODE_DISABLED_MESSAGE = "skipped: the node is disabled";

function taskState(rows: Pick<TaskNodeRow, "state">[]): CacheTaskState {
  // Disabled nodes neither run the task nor hold it up.
  const nodes = rows.filter((n) => n.state !== "skipped");
  if (nodes.length === 0) return "succeeded";
  const finished = nodes.filter((n) => n.state === "succeeded" || n.state === "failed");
  if (finished.length === nodes.length) {
    return finished.some((n) => n.state === "failed") ? "failed" : "succeeded";
  }
  if (finished.length === 0 && nodes.every((n) => n.state === "pending")) return "pending";
  return "running";
}

async function toTaskDtos(db: Executor, rows: TaskRow[]): Promise<CacheTask[]> {
  if (rows.length === 0) return [];
  const nodes = await db
    .select()
    .from(schema.cacheTaskNode)
    .where(
      inArray(
        schema.cacheTaskNode.taskId,
        rows.map((r) => r.id),
      ),
    )
    .orderBy(schema.cacheTaskNode.nodeName);
  const siteIds = [...new Set(rows.flatMap((r) => r.siteIds))];
  const sites = siteIds.length
    ? await db
        .select({ id: schema.site.id, name: schema.site.name })
        .from(schema.site)
        .where(inArray(schema.site.id, siteIds))
    : [];
  return rows.map((r) => {
    const taskNodes = nodes.filter((n) => n.taskId === r.id);
    const type = r.type as CacheTaskType;
    const [first] = r.payload as unknown as CacheTaskItem[];
    return {
      id: r.id,
      type,
      targets: r.targets,
      sites: r.siteIds.flatMap((id) => {
        const site = sites.find((s) => s.id === id);
        return site ? [site] : [];
      }),
      variants:
        type === "prefetch" || type === "sitemap"
          ? orderedVariants(first?.variants ?? ["desktop"])
          : [],
      maxUrls: type === "sitemap" ? (first?.maxUrls ?? SITEMAP_MAX_URLS.default) : null,
      state: taskState(taskNodes),
      nodes: taskNodes.map((n) => {
        const error = taskError(n.errorCode, n.errorParams, n.message);
        return {
          nodeId: n.nodeId,
          nodeName: n.nodeName,
          state: n.state as CacheTaskNodeState,
          message: n.message,
          errorCode: error.code,
          errorParams: error.params,
          succeeded: n.succeeded,
          failed: n.failed,
          finishedAt: n.finishedAt?.toISOString() ?? null,
          recoveredAt: n.recoveredAt?.toISOString() ?? null,
        };
      }),
      source: r.source === "recovery" || r.source === "purge_method" ? r.source : "user",
      createdByName: r.createdByName,
      createdAt: r.createdAt.toISOString(),
      finishedAt: r.finishedAt?.toISOString() ?? null,
    };
  });
}

/**
 * Creates a purge or prefetch task: resolves URLs, hosts and site ids to
 * sites (a purge to each cluster's site that serves a host, a prefetch to
 * one site: resolveHosts), fans the task out to every node of their
 * clusters and wakes their watch streams. Host and tag purges, sitemaps
 * and mobile prefetches need every active node of those clusters to run
 * them (purge-tag-v1, prefetch-v2).
 */
export async function createCacheTask(
  db: Database,
  input: CacheTaskCreate,
  ctx: { actor: Actor; source?: "purge_method"; siteId?: string },
): Promise<CacheTask> {
  return db.transaction(async (tx) => {
    // PURGE-method tasks: the quota is counted under the site's lock, in the
    // transaction that inserts the task, so concurrent requests cannot all
    // see room.
    if (ctx.source === "purge_method" && ctx.siteId) {
      await lockPurgeMethod(tx, ctx.siteId);
      const retryAfter = await purgeMethodRetryAfter(tx, ctx.siteId);
      if (retryAfter > 0) throw new PurgeMethodLimited(retryAfter);
    }
    const items: CacheTaskItem[] = [];
    const targets: string[] = [];
    const siteNames = new Map<string, string>();
    const variants = orderedVariants(input.variants ?? ["desktop"]);
    const maxUrls = input.maxUrls ?? SITEMAP_MAX_URLS.default;
    const blank = { host: "", path: "", query: "", url: "" };

    if (input.type === "site" || input.type === "tag") {
      const ids = [...new Set(input.siteIds)];
      const tags = input.type === "tag" ? normalizeTags(input.tags ?? []) : [];
      const sites = await tx
        .select()
        .from(schema.site)
        .where(inArray(schema.site.id, ids))
        .orderBy(schema.site.name, schema.site.id);
      if (sites.length !== ids.length) fail("SITE_NOT_FOUND", "site not found");
      for (const site of sites) assertServing(site);
      for (const site of sites) {
        siteNames.set(site.id, site.name);
        if (input.type === "site") {
          targets.push(site.name);
          items.push({ siteId: site.id, clusterId: site.clusterId, type: "site", ...blank });
        } else {
          for (const tag of tags)
            items.push({ siteId: site.id, clusterId: site.clusterId, type: "tag", ...blank, tag });
        }
      }
      if (input.type === "tag") targets.push(...tags);
    } else if (input.type === "host") {
      const hosts = normalizeHosts(input.hosts ?? []);
      const resolved = await resolveHosts(tx, hosts);
      const unknown = hosts.filter((h) => !resolved.has(h));
      if (unknown.length) {
        const list = unknown.slice(0, 5).join(", ");
        fail("CACHE_TASK_HOST_UNKNOWN", `no site serves: ${list}`, { hosts: list });
      }
      for (const site of [...resolved.values()].flat()) assertServing(site);
      for (const host of hosts) {
        const sites = resolved.get(host);
        if (!sites) continue;
        targets.push(host);
        for (const site of sites) {
          siteNames.set(site.siteId, site.siteName);
          items.push({
            siteId: site.siteId,
            clusterId: site.clusterId,
            type: "host",
            ...blank,
            host,
          });
        }
      }
    } else {
      const parsed: ParsedTarget[] = [];
      const invalid: string[] = [];
      for (const raw of new Set(input.urls)) {
        const target = parseTarget(raw, input.type);
        if (target) parsed.push(target);
        else invalid.push(raw);
      }
      if (invalid.length) {
        const urls = invalid.slice(0, 5).join(", ");
        fail("CACHE_TASK_URL_INVALID", `invalid URL: ${urls}`, { urls });
      }
      const fetches = input.type === "prefetch" || input.type === "sitemap";
      const resolved = await resolveHosts(tx, [...new Set(parsed.map((p) => p.host))], {
        single: fetches,
      });
      const unknown = [...new Set(parsed.map((p) => p.host).filter((h) => !resolved.has(h)))];
      if (unknown.length) {
        const hosts = unknown.slice(0, 5).join(", ");
        fail("CACHE_TASK_HOST_UNKNOWN", `no site serves: ${hosts}`, { hosts });
      }
      // A PURGE request purges URLs of its own site only.
      if (ctx.siteId) {
        const foreign = [...resolved.entries()]
          .filter(([, sites]) => !sites.some((site) => site.siteId === ctx.siteId))
          .map(([host]) => host);
        if (foreign.length) {
          const hosts = foreign.join(", ");
          fail("CACHE_TASK_HOST_UNKNOWN", `the site does not serve: ${hosts}`, { hosts });
        }
        for (const [host, sites] of resolved)
          resolved.set(
            host,
            sites.filter((site) => site.siteId === ctx.siteId),
          );
      }
      for (const site of [...resolved.values()].flat()) assertServing(site);
      const seen = new Set<string>();
      for (const target of parsed) {
        const sites = resolved.get(target.host);
        if (!sites || seen.has(target.url)) continue;
        seen.add(target.url);
        targets.push(target.url);
        for (const site of sites) {
          siteNames.set(site.siteId, site.siteName);
          items.push({
            siteId: site.siteId,
            clusterId: site.clusterId,
            type: input.type,
            host: target.host,
            path: target.path,
            query: input.type === "url" || input.type === "sitemap" ? target.query : "",
            url: fetches ? target.url : "",
            ...(fetches ? { variants } : {}),
            ...(input.type === "sitemap" ? { maxUrls } : {}),
          });
        }
      }
    }

    const clusterIds = [...new Set(items.map((i) => i.clusterId))];
    await assertTaskFeatures(tx, clusterIds, [
      ...(input.type === "host" || input.type === "tag" ? [PURGE_TAG_FEATURE] : []),
      ...(input.type === "sitemap" || (input.type === "prefetch" && variants.includes("mobile"))
        ? [PREFETCH_V2_FEATURE]
        : []),
    ]);
    const nodes = await tx
      .select({
        id: schema.node.id,
        name: schema.node.name,
        clusterId: schema.node.clusterId,
        status: schema.node.status,
      })
      .from(schema.node)
      .where(inArray(schema.node.clusterId, clusterIds));
    // Only enabled nodes get the task; disabled ones are listed as skipped.
    const active = nodes.filter((n) => n.status === "active");
    const now = new Date();
    const [task] = await tx
      .insert(schema.cacheTask)
      .values({
        type: input.type,
        targets,
        siteIds: [...siteNames.keys()],
        payload: items as unknown as Record<string, string>[],
        createdByUserId: publisher(ctx.actor),
        createdByName: ctx.actor.name ?? "",
        ...(ctx.source ? { source: ctx.source } : {}),
        finishedAt: active.length === 0 ? now : null,
      })
      .returning();
    if (!task) throw new Error("cache task insert failed");
    if (nodes.length) {
      await tx.insert(schema.cacheTaskNode).values(
        nodes.map((n) => ({
          taskId: task.id,
          nodeId: n.id,
          clusterId: n.clusterId,
          nodeName: n.name,
          ...(n.status === "active"
            ? {}
            : {
                state: "skipped",
                message: NODE_DISABLED_MESSAGE,
                errorCode: "node_disabled",
                finishedAt: now,
              }),
        })),
      );
    }
    if (active.length) {
      await tx.execute(sql`select pg_notify(${TASKS_CHANNEL}, ${JSON.stringify({ clusterIds })})`);
    }
    const prefetch = input.type === "prefetch" || input.type === "sitemap";
    await recordAudit(tx, ctx.actor, {
      action: `cache.${prefetch ? "prefetch" : "purge"}`,
      targetType: "cache_task",
      targetId: task.id,
      targetName: targets.length === 1 ? (targets[0] ?? "") : `${targets.length} × ${input.type}`,
      metadata: {
        type: input.type,
        ...(ctx.source === "purge_method" ? { method: "PURGE" } : {}),
        targets: targets.slice(0, 20),
        count: targets.length,
        ...(prefetch ? { variants } : {}),
        ...(input.type === "sitemap" ? { maxUrls } : {}),
        sites: [...siteNames.values()],
        nodes: active.length,
        skippedNodes: nodes.length - active.length,
      },
    });
    const [dto] = await toTaskDtos(tx, [task]);
    if (!dto) throw new Error("cache task not readable after insert");
    return dto;
  });
}

export async function listCacheTasks(
  db: Database,
  query: { siteId?: string; page: number; pageSize: number },
): Promise<{ items: CacheTask[]; total: number }> {
  const where = query.siteId ? arrayContains(schema.cacheTask.siteIds, [query.siteId]) : undefined;
  const [total] = await db.select({ n: count() }).from(schema.cacheTask).where(where);
  const rows = await db
    .select()
    .from(schema.cacheTask)
    .where(where)
    .orderBy(desc(schema.cacheTask.createdAt), desc(schema.cacheTask.id))
    .limit(query.pageSize)
    .offset((query.page - 1) * query.pageSize);
  return { items: await toTaskDtos(db, rows), total: total?.n ?? 0 };
}

export async function getCacheTask(db: Database, id: string): Promise<CacheTask> {
  const [row] = await db.select().from(schema.cacheTask).where(eq(schema.cacheTask.id, id));
  if (!row) fail("CACHE_TASK_NOT_FOUND", "cache task not found");
  const [dto] = await toTaskDtos(db, [row]);
  if (!dto) fail("CACHE_TASK_NOT_FOUND", "cache task not found");
  return dto;
}

/** Tasks waiting for a node: pending, or handed out without a result for too long. */
function deliverable(nodeId: string, now: Date) {
  return and(
    eq(schema.cacheTaskNode.nodeId, nodeId),
    or(
      eq(schema.cacheTaskNode.state, "pending"),
      and(
        eq(schema.cacheTaskNode.state, "running"),
        lt(schema.cacheTaskNode.dispatchedAt, new Date(now.getTime() - CACHE_TASK_REDISPATCH_MS)),
      ),
    ),
  );
}

/** Purge types: a purge a node missed leaves stale objects in its cache. */
const PURGE_TYPES = ["url", "prefix", "site", "host", "tag"];

/**
 * A delivery that was never executed within CACHE_TASK_TTL_MS
 * (task_expired) or skipped while its node was disabled (node_disabled),
 * and not made up yet.
 */
const unrecovered = and(
  isNull(schema.cacheTaskNode.recoveredAt),
  or(
    and(
      eq(schema.cacheTaskNode.state, "failed"),
      eq(schema.cacheTaskNode.errorCode, "task_expired"),
    ),
    and(
      eq(schema.cacheTaskNode.state, "skipped"),
      eq(schema.cacheTaskNode.errorCode, "node_disabled"),
    ),
  ),
);

/** Purges an enabled node missed (unrecovered deliveries of purge tasks). */
function missedPurges(nodeId: string) {
  return and(
    eq(schema.cacheTaskNode.nodeId, nodeId),
    unrecovered,
    inArray(schema.cacheTask.type, PURGE_TYPES),
    eq(schema.node.status, "active"),
  );
}

/** Whether a node has tasks to pull: deliverable ones, or missed purges to make up. */
export async function hasDeliverableTasks(db: Executor, nodeId: string): Promise<boolean> {
  const waiting = db
    .select({ taskId: schema.cacheTaskNode.taskId })
    .from(schema.cacheTaskNode)
    .where(deliverable(nodeId, new Date()));
  const missed = db
    .select({ taskId: schema.cacheTaskNode.taskId })
    .from(schema.cacheTaskNode)
    .innerJoin(schema.cacheTask, eq(schema.cacheTask.id, schema.cacheTaskNode.taskId))
    .innerJoin(schema.node, eq(schema.node.id, schema.cacheTaskNode.nodeId))
    .where(missedPurges(nodeId));
  const [task] = await waiting.unionAll(missed).limit(1);
  return task !== undefined;
}

/**
 * N-M4: a node that comes back after purges expired unexecuted (or were
 * skipped while it was disabled) still holds the objects they should have
 * removed. For every site those purges touched, it gets one whole-site purge
 * (one task, only for this node, source "recovery"), and
 * the missed deliveries are flagged with recovered_at so this happens once.
 */
async function recoverMissedPurges(
  tx: Executor,
  node: { id: string; clusterId: string },
  now: Date,
): Promise<number> {
  const missed = await tx
    .select({
      taskId: schema.cacheTaskNode.taskId,
      payload: schema.cacheTask.payload,
      nodeName: schema.node.name,
    })
    .from(schema.cacheTaskNode)
    .innerJoin(schema.cacheTask, eq(schema.cacheTask.id, schema.cacheTaskNode.taskId))
    .innerJoin(schema.node, eq(schema.node.id, schema.cacheTaskNode.nodeId))
    .where(missedPurges(node.id))
    .for("update", { of: schema.cacheTaskNode, skipLocked: true });
  if (missed.length === 0) return 0;
  const nodeName = missed[0]?.nodeName ?? "";
  const siteIds = [
    ...new Set(
      missed.flatMap((m) =>
        (m.payload as unknown as CacheTaskItem[])
          .filter((i) => i.clusterId === node.clusterId)
          .map((i) => i.siteId),
      ),
    ),
  ];
  // Sites deleted since, or moved to another cluster, are no longer on this node.
  const sites = siteIds.length
    ? await tx
        .select({
          id: schema.site.id,
          name: schema.site.name,
        })
        .from(schema.site)
        .where(and(inArray(schema.site.id, siteIds), eq(schema.site.clusterId, node.clusterId)))
        .orderBy(schema.site.name)
    : [];
  const missedTasks = missed.map((m) => m.taskId);
  if (sites.length) {
    const items: CacheTaskItem[] = sites.map((site) => ({
      siteId: site.id,
      clusterId: node.clusterId,
      type: "site",
      host: "",
      path: "",
      query: "",
      url: "",
    }));
    const targets = sites.map((s) => s.name);
    const [task] = await tx
      .insert(schema.cacheTask)
      .values({
        type: "site",
        source: "recovery",
        targets,
        siteIds: sites.map((s) => s.id),
        payload: items as unknown as Record<string, string>[],
        createdAt: now,
      })
      .returning();
    if (!task) throw new Error("recovery task insert failed");
    await tx
      .insert(schema.cacheTaskNode)
      .values({ taskId: task.id, nodeId: node.id, clusterId: node.clusterId, nodeName });
    await recordAudit(tx, systemActor, {
      action: "cache.purge",
      targetType: "cache_task",
      targetId: task.id,
      targetName: targets.length === 1 ? (targets[0] ?? "") : `${targets.length} × site`,
      metadata: {
        type: "site",
        recovery: true,
        nodeId: node.id,
        node: nodeName,
        sites: targets,
        missedTasks: missedTasks.slice(0, 20),
        missedCount: missedTasks.length,
      },
    });
  }
  await tx
    .update(schema.cacheTaskNode)
    .set({ recoveredAt: now })
    .where(
      and(
        eq(schema.cacheTaskNode.nodeId, node.id),
        inArray(schema.cacheTaskNode.taskId, missedTasks),
      ),
    );
  return sites.length ? 1 : 0;
}

/** The task types that purge (the nodes' purge lane pulls only these). */
const PURGE_TASK_TYPES: readonly CacheTaskType[] = ["url", "prefix", "site", "host", "tag"];

/**
 * Hands out the oldest deliverable tasks of a node and marks them running
 * (only purges with purgeOnly: the node's purge lane, PullTasksRequest
 * .purge_only). Only the items for the node's cluster are returned. Purges
 * older than CACHE_TASK_TTL_MS are not run any more: they expire, and
 * together with purges skipped while the node was disabled they are made up
 * with whole-site purges (recoverMissedPurges).
 */
export async function pullCacheTasks(
  db: Database,
  node: { id: string; clusterId: string },
  max: number,
  { purgeOnly = false }: { purgeOnly?: boolean } = {},
): Promise<{ id: string; type: string; createdAt: Date; items: CacheTaskItem[] }[]> {
  const now = new Date();
  return db.transaction(async (tx) => {
    await expireDeliveries(tx, now, node.id);
    await recoverMissedPurges(tx, node, now);
    const rows = await tx
      .select({ task: schema.cacheTask })
      .from(schema.cacheTaskNode)
      .innerJoin(schema.cacheTask, eq(schema.cacheTask.id, schema.cacheTaskNode.taskId))
      .where(
        and(
          deliverable(node.id, now),
          purgeOnly ? inArray(schema.cacheTask.type, [...PURGE_TASK_TYPES]) : undefined,
        ),
      )
      .orderBy(schema.cacheTask.createdAt)
      .limit(max)
      .for("update", { of: schema.cacheTaskNode, skipLocked: true });
    if (rows.length === 0) return [];
    await tx
      .update(schema.cacheTaskNode)
      .set({ state: "running", dispatchedAt: now })
      .where(
        and(
          eq(schema.cacheTaskNode.nodeId, node.id),
          inArray(
            schema.cacheTaskNode.taskId,
            rows.map((r) => r.task.id),
          ),
        ),
      );
    return rows.map(({ task }) => ({
      id: task.id,
      type: task.type,
      createdAt: task.createdAt,
      items: (task.payload as unknown as CacheTaskItem[]).filter(
        (i) => i.clusterId === node.clusterId,
      ),
    }));
  });
}

/**
 * The sites among `siteIds` whose cache key separates mobile and desktop
 * user agents now: only their prefetches go out in the mobile variant.
 */
export async function deviceTypeSites(db: Executor, siteIds: string[]): Promise<Set<string>> {
  const ids = [...new Set(siteIds)];
  if (ids.length === 0) return new Set();
  const rows = await db
    .select({ id: schema.site.id, cacheKey: schema.site.cacheKey })
    .from(schema.site)
    .where(inArray(schema.site.id, ids));
  return new Set(rows.filter((row) => readCacheKey(row.cacheKey).deviceType).map((row) => row.id));
}

/** Records a node's result; the task finishes once every node reported. */
export async function reportCacheTaskResult(
  db: Database,
  node: { id: string },
  result: {
    taskId: string;
    state: "succeeded" | "failed";
    message: string;
    /** Stable code of the outcome (nodes before v0.2.1 send none). */
    errorCode?: string;
    errorParams?: Record<string, string>;
    succeeded: number;
    failed: number;
    finishedAt: Date;
  },
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const updated = await tx
      .update(schema.cacheTaskNode)
      .set({
        state: result.state,
        message: result.message.slice(0, 2000),
        errorCode: cleanErrorCode(result.errorCode),
        errorParams: cleanErrorParams(result.errorParams),
        succeeded: result.succeeded,
        failed: result.failed,
        finishedAt: result.finishedAt,
      })
      .where(
        and(
          eq(schema.cacheTaskNode.taskId, result.taskId),
          eq(schema.cacheTaskNode.nodeId, node.id),
          inArray(schema.cacheTaskNode.state, ["pending", "running"]),
        ),
      )
      .returning({ taskId: schema.cacheTaskNode.taskId });
    if (updated.length === 0) return false;
    await finishIfDone(tx, [result.taskId]);
    return true;
  });
}

async function finishIfDone(tx: Executor, taskIds: string[]) {
  if (taskIds.length === 0) return;
  await tx
    .update(schema.cacheTask)
    .set({ finishedAt: new Date() })
    .where(
      and(
        inArray(schema.cacheTask.id, taskIds),
        sql`${schema.cacheTask.finishedAt} is null`,
        sql`not exists (select 1 from ${schema.cacheTaskNode} where ${schema.cacheTaskNode.taskId} = ${schema.cacheTask.id} and ${schema.cacheTaskNode.state} in ('pending', 'running'))`,
      ),
    );
}

/**
 * Marks the unfinished deliveries of a node that is being disabled as
 * skipped (node_disabled) instead of leaving them pending or running until
 * they expire; tasks that only waited for this node finish. Runs in the
 * transaction that disables the node.
 */
export async function skipNodeTasks(tx: Executor, nodeId: string, now = new Date()) {
  const skipped = await tx
    .update(schema.cacheTaskNode)
    .set({
      state: "skipped",
      message: NODE_DISABLED_MESSAGE,
      errorCode: "node_disabled",
      errorParams: {},
      finishedAt: now,
    })
    .where(
      and(
        eq(schema.cacheTaskNode.nodeId, nodeId),
        inArray(schema.cacheTaskNode.state, ["pending", "running"]),
      ),
    )
    .returning({ taskId: schema.cacheTaskNode.taskId });
  await finishIfDone(tx, [...new Set(skipped.map((s) => s.taskId))]);
  return skipped.length;
}

/** English text of a delivery that expired unexecuted (code task_expired). */
const TASK_EXPIRED_MESSAGE = "expired: the node did not report a result";

/**
 * Fails the unfinished deliveries (of one node, or all) of tasks older than
 * CACHE_TASK_TTL_MS with task_expired; the tasks finish once nothing is left.
 */
async function expireDeliveries(tx: Executor, now: Date, nodeId?: string): Promise<number> {
  const cutoff = new Date(now.getTime() - CACHE_TASK_TTL_MS);
  const expired = await tx
    .update(schema.cacheTaskNode)
    .set({
      state: "failed",
      message: TASK_EXPIRED_MESSAGE,
      errorCode: "task_expired",
      errorParams: {},
      finishedAt: now,
    })
    .where(
      and(
        nodeId ? eq(schema.cacheTaskNode.nodeId, nodeId) : undefined,
        inArray(schema.cacheTaskNode.state, ["pending", "running"]),
        inArray(
          schema.cacheTaskNode.taskId,
          tx
            .select({ id: schema.cacheTask.id })
            .from(schema.cacheTask)
            .where(lt(schema.cacheTask.createdAt, cutoff)),
        ),
      ),
    )
    .returning({ taskId: schema.cacheTaskNode.taskId });
  await finishIfDone(tx, [...new Set(expired.map((e) => e.taskId))]);
  return expired.length;
}

/**
 * Fails deliveries that no node ran within CACHE_TASK_TTL_MS (node offline);
 * missed purges are made up when the node pulls tasks again.
 */
export async function expireCacheTasks(db: Database, now = new Date()): Promise<number> {
  return db.transaction((tx) => expireDeliveries(tx, now));
}

/**
 * Deletes tasks older than CACHE_TASK_RETENTION_MS with their deliveries,
 * except a purge a node has yet to make up (kept until the node pulls tasks
 * again, or is deleted) and a task with deliveries still open (not expired
 * yet). Returns how many tasks were deleted.
 */
export async function pruneCacheTasks(db: Database, now = new Date()): Promise<number> {
  const task = schema.cacheTask,
    delivery = schema.cacheTaskNode;
  return deleteInBatches(
    db,
    task,
    and(
      lt(task.createdAt, new Date(now.getTime() - CACHE_TASK_RETENTION_MS)),
      notExists(
        db
          .select({ taskId: delivery.taskId })
          .from(delivery)
          .where(
            and(
              eq(delivery.taskId, task.id),
              or(
                inArray(delivery.state, ["pending", "running"]),
                and(inArray(task.type, PURGE_TYPES), unrecovered),
              ),
            ),
          ),
      ),
    ),
  );
}

/** PURGE-method tasks a site may create per minute (all nodes together). */
export const PURGE_METHOD_TASKS_PER_MINUTE = 120;

/** The site created PURGE_METHOD_TASKS_PER_MINUTE tasks within the last minute. */
export class PurgeMethodLimited extends Error {
  constructor(readonly retryAfter: number) {
    super(`retry after ${retryAfter}`);
  }
}

/**
 * Seconds until the site may create another PURGE-method task, 0 when it
 * may now: at most PURGE_METHOD_TASKS_PER_MINUTE in any minute. The window
 * is measured with the database's clock, which also stamps the tasks.
 */
export async function purgeMethodRetryAfter(db: Executor, siteId: string) {
  const rows = await db
    .select({
      createdAt: schema.cacheTask.createdAt,
      now: sql<Date>`now()`.mapWith(schema.cacheTask.createdAt),
    })
    .from(schema.cacheTask)
    .where(
      and(
        eq(schema.cacheTask.source, "purge_method"),
        arrayContains(schema.cacheTask.siteIds, [siteId]),
        gt(schema.cacheTask.createdAt, sql`now() - interval '60 seconds'`),
      ),
    )
    .orderBy(desc(schema.cacheTask.createdAt))
    .limit(PURGE_METHOD_TASKS_PER_MINUTE);
  if (rows.length < PURGE_METHOD_TASKS_PER_MINUTE) return 0;
  const last = rows[rows.length - 1];
  if (!last) return 0;
  return Math.max(1, Math.ceil((last.createdAt.getTime() + 60_000 - last.now.getTime()) / 1000));
}
