import {
  chooseTiers,
  clusterTcpPorts,
  decodeNodeConfig,
  type TierCandidate,
  type TieredCacheModel,
  type TierHopModel,
  tierTargetId,
} from "@edgeweir/config-compiler";
import {
  type AnalyticsRange,
  nodeSupportsFeature,
  SITE_TIERED_CACHE_DEFAULTS,
  type SiteTieredCacheSettings,
  siteTieredCacheSettings,
  TIER_HIT_STATUSES,
  TIER_PATH_FEATURE,
  TIER_UPPER_FEATURE,
  TIERED_CACHE_DEFAULTS,
  TIERED_CACHE_FEATURE,
  type TieredCacheSettings,
  type TierIdleReason,
  type TierSelection,
  type TierStats,
  type TierTopology,
  tieredCacheSettings,
} from "@edgeweir/contract";
import { type Database, schema } from "@edgeweir/db";
import { and, asc, desc, eq, gt, inArray, lt, ne, sql } from "drizzle-orm";
import { fail } from "../lib/errors";
import { lockClusterPublish, lockListenerPorts } from "../lib/locks";
import { isOnline } from "../lib/node-online";
import { rangeWindow, sourceFor } from "./analytics";
import { type Actor, recordAudit, systemActor } from "./audit";
import { assertNoNodeListenerConflict } from "./extension-node-settings";
import { downAddresses, nodeIpRows, schedulingAddressesOf } from "./node-addresses";
import {
  type Executor,
  latestRevision,
  publishClusters,
  publishRevision,
  type Tx,
} from "./revisions";
import { defineSetting } from "./settings";
import { publishSiteChange } from "./site-change";
import { findSite } from "./sites";
import { decidePath, type PathState, pathTarget, structure } from "./tier-path";

/**
 * Tiered cache (ADR-0073): the console-wide topology and each site's, the
 * upper tiers chosen per site (tier_selection, with hysteresis) from the
 * nodes' round trip times to the sites' origins (tier_latency), and the
 * model compiled into NodeConfig.tiered_cache.
 */

const tieredCacheSetting = defineSetting({
  key: "tiered_cache",
  schema: tieredCacheSettings,
  defaults: TIERED_CACHE_DEFAULTS as TieredCacheSettings,
  auditAction: "system.tiered_cache_update",
  targetName: "tiered_cache",
});

export const getTieredCache = tieredCacheSetting.read;

/** Measurements older than this do not count (a node measures every minute). */
const TIER_LATENCY_MAX_AGE_MS = 10 * 60_000;
/** Nodes not seen for this long cannot serve as upper tiers. */
export const TIER_NODE_MAX_SILENCE_MS = 10 * 60_000;
const TIER_MIN_RESIDENCE_MS = 10 * 60_000;

export function readSiteTieredCache(stored: unknown): SiteTieredCacheSettings {
  if (!stored || typeof stored !== "object")
    return { ...SITE_TIERED_CACHE_DEFAULTS, upperNodeIds: [], upperNodeGroupIds: [] };
  const parsed = siteTieredCacheSettings.safeParse({ ...SITE_TIERED_CACHE_DEFAULTS, ...stored });
  return parsed.success
    ? parsed.data
    : { ...SITE_TIERED_CACHE_DEFAULTS, upperNodeIds: [], upperNodeGroupIds: [] };
}

interface Effective {
  mode: "off" | "observe" | "auto";
  topology: TierTopology;
  inherited: boolean;
  upperNodeIds: readonly string[];
  upperNodeGroupIds: readonly string[];
}

function effective(site: SiteTieredCacheSettings, global: TieredCacheSettings): Effective {
  if (site.topology === "inherit")
    return {
      mode: site.pathQuality?.mode ?? "off",
      topology: global.topology,
      inherited: true,
      upperNodeIds: global.upperNodeIds,
      upperNodeGroupIds: global.upperNodeGroupIds,
    };
  return {
    mode: site.pathQuality?.mode ?? "off",
    topology: site.topology,
    inherited: false,
    upperNodeIds: site.upperNodeIds,
    upperNodeGroupIds: site.upperNodeGroupIds,
  };
}

/** Lowest reachable scheduling level, IPv4 first within the level. */
export function tierAddressOf(
  rows: Parameters<typeof schedulingAddressesOf>[0],
  down: ReadonlySet<string> = new Set(),
): string {
  // A tier link has one endpoint. Never prefer backup IPv4 over a lower-level IPv6.
  const reachable = schedulingAddressesOf(rows).filter((a) => !down.has(a.address));
  return (
    reachable.find((a) => a.level === reachable[0]?.level && !a.address.includes(":"))?.address ??
    reachable[0]?.address ??
    ""
  );
}

interface TierNodeRow {
  id: string;
  name: string;
  regionId: string | null;
  regionName: string | null;
  nodeGroupId: string | null;
  features: string[];
  lastSeenAt: Date | null;
  healthy: boolean | null;
  state: string | null;
  retiring: Date | null;
  expires: Date | null;
  probes: (typeof schema.nodeConfigStatus.$inferSelect)["tierProbes"] | null;
}

/** A cluster's active nodes, the ones taking part as candidates, their addresses and latencies. */
async function loadTierNodes(db: Executor, clusterId: string, now: number) {
  const nodes: TierNodeRow[] = await db
    .select({
      id: schema.node.id,
      name: schema.node.name,
      regionId: schema.nodeGroup.regionId,
      regionName: schema.region.name,
      nodeGroupId: schema.node.nodeGroupId,
      features: schema.node.supportedFeatures,
      lastSeenAt: schema.node.lastSeenAt,
      healthy: schema.nodeConfigStatus.dataPlaneHealthy,
      state: schema.nodeConfigStatus.state,
      retiring: schema.node.decommissionRequestedAt,
      expires: schema.node.certNotAfter,
      probes: schema.nodeConfigStatus.tierProbes,
    })
    .from(schema.node)
    .leftJoin(schema.nodeConfigStatus, eq(schema.nodeConfigStatus.nodeId, schema.node.id))
    .leftJoin(schema.nodeGroup, eq(schema.nodeGroup.id, schema.node.nodeGroupId))
    .leftJoin(schema.region, eq(schema.region.id, schema.nodeGroup.regionId))
    .where(and(eq(schema.node.clusterId, clusterId), eq(schema.node.status, "active")))
    .orderBy(asc(schema.node.id));
  const participants = nodes.filter(
    (n) =>
      nodeSupportsFeature(n.features, TIERED_CACHE_FEATURE) &&
      !!n.lastSeenAt &&
      now - n.lastSeenAt.getTime() <= TIER_NODE_MAX_SILENCE_MS,
  );
  const ips = await nodeIpRows(
    db,
    participants.map((n) => n.id),
  );
  const down = await downAddresses(
    db,
    participants.map((n) => n.id),
  );
  const addresses: Record<string, string> = {};
  for (const n of participants)
    addresses[n.id] = tierAddressOf(ips.get(n.id) ?? [], down.get(n.id));
  const candidates: TierCandidate[] = participants.map((n) => ({
    id: n.id,
    regionId: n.regionId,
    upper:
      nodeSupportsFeature(n.features, TIER_UPPER_FEATURE) &&
      addresses[n.id] !== "" &&
      !n.retiring &&
      n.healthy !== false &&
      n.state !== "failed" &&
      (!n.expires || n.expires.getTime() > now),
    groupIds: n.nodeGroupId ? [n.nodeGroupId] : [],
  }));
  // A silent lower can keep its route. Never send another node to it as an upper.
  const silent = nodes.filter(
    (n) =>
      nodeSupportsFeature(n.features, TIERED_CACHE_FEATURE) &&
      n.lastSeenAt &&
      now - n.lastSeenAt.getTime() > TIER_NODE_MAX_SILENCE_MS,
  );
  const latencyRows = participants.length
    ? await db
        .select()
        .from(schema.tierLatency)
        .where(
          and(
            inArray(
              schema.tierLatency.nodeId,
              participants.map((n) => n.id),
            ),
            gt(schema.tierLatency.measuredAt, new Date(now - TIER_LATENCY_MAX_AGE_MS)),
          ),
        )
    : [];
  const latency = new Map<string, number>();
  const measurements = new Map(
    latencyRows.filter((row) => row.samples).map((row) => [row.nodeId + "|" + row.targetId, row]),
  );
  for (const row of latencyRows)
    if (row.ok && !row.samples) latency.set(`${row.nodeId}|${row.targetId}`, row.rttMs);
  const rttFor = (targetId: string) => (nodeId: string) =>
    targetId ? (latency.get(`${nodeId}|${targetId}`) ?? null) : null;
  const online = new Set(
    participants
      .filter(
        (n) =>
          isOnline(n.lastSeenAt, now) && !n.retiring && n.healthy !== false && n.state !== "failed",
      )
      .map((n) => n.id),
  );
  const supported = new Set(
    participants
      .filter((n) => online.has(n.id) && n.features.includes(TIER_PATH_FEATURE))
      .map((n) => n.id),
  );
  return { nodes, candidates, silent, addresses, rttFor, measurements, online, supported };
}

interface TierSite {
  id: string;
  name: string;
  enabled: boolean;
  settings: Effective;
  scope: string;
  /** The default origin group's first primary origin; null without one. */
  target: { id: string; host: string; port: number } | null;
}

/** The cluster's sites with their effective topology and latency target. */
async function loadTierSites(db: Executor, clusterId: string): Promise<TierSite[]> {
  const global = await getTieredCache(db);
  const sites = await db
    .select({
      id: schema.site.id,
      name: schema.site.name,
      enabled: schema.site.enabled,
      tieredCache: schema.site.tieredCache,
    })
    .from(schema.site)
    .where(eq(schema.site.clusterId, clusterId))
    .orderBy(asc(schema.site.id));
  const ids = sites.map((s) => s.id);
  const origins = ids.length
    ? await db
        .select({
          siteId: schema.originPool.siteId,
          poolId: schema.origin.poolId,
          scheme: schema.origin.scheme,
          protocol: schema.originPool.protocol,
          address: schema.origin.address,
          port: schema.origin.port,
        })
        .from(schema.origin)
        .innerJoin(schema.originPool, eq(schema.originPool.id, schema.origin.poolId))
        .where(
          and(
            inArray(schema.originPool.siteId, ids),
            eq(schema.origin.groupName, ""),
            eq(schema.origin.backup, false),
          ),
        )
        .orderBy(asc(schema.origin.createdAt), asc(schema.origin.id))
    : [];
  const scopes = new Map<string, string>();
  const first = new Map<string, { host: string; port: number }>();
  for (const o of origins)
    if (!first.has(o.siteId)) {
      scopes.set(o.siteId, [o.poolId, o.scheme, o.protocol].join("|"));
      first.set(o.siteId, { host: o.address.toLowerCase(), port: o.port });
    }
  return sites.map((s) => {
    const origin = first.get(s.id);
    return {
      id: s.id,
      name: s.name,
      enabled: s.enabled,
      scope: scopes.get(s.id) ?? "",
      settings: effective(readSiteTieredCache(s.tieredCache), global),
      target: origin ? { id: tierTargetId(origin.host, origin.port), ...origin } : null,
    };
  });
}

const tiered = (site: TierSite) => site.enabled && site.settings.topology !== "off";

/**
 * Chooses the upper tiers of the cluster's sites again and stores the
 * choices (tier_selection); a choice stays while the hysteresis keeps it.
 * Returns the number of sites whose upper tiers changed. Callers hold the
 * cluster's publish lock.
 */
export async function syncTierSelections(
  tx: Executor,
  clusterId: string,
  now = Date.now(),
): Promise<number> {
  const sites = await loadTierSites(tx, clusterId);

  const previous = new Map(
    (
      await tx
        .select()
        .from(schema.tierSelection)
        .where(
          inArray(
            schema.tierSelection.siteId,
            sites.map((s) => s.id),
          ),
        )
    ).map((row) => [row.siteId, row]),
  );
  if ([...previous.values()].some((row) => Number(row.pathState?.at) > now)) return 0;
  const cluster = sites.some(tiered) ? await loadTierNodes(tx, clusterId, now) : null;
  const { port } = await getTieredCache(tx);
  const leases = new Map<string, Map<string, ReturnType<typeof pathTarget>>>();
  let changed = 0;
  for (const site of sites) {
    const before = previous.get(site.id);
    if (!cluster || !tiered(site)) {
      if (before) {
        await tx.delete(schema.tierSelection).where(eq(schema.tierSelection.siteId, site.id));
        if (before.hops.length > 0) changed++;
      }
      continue;
    }
    const topology = site.settings.topology as Exclude<TierTopology, "off">;
    const targetId = site.target?.id ?? "";
    const comparable = before && before.topology === topology && before.targetId === targetId;
    const previousHops = comparable ? (before.hops as TierHopModel[]) : null;
    let candidates = cluster.candidates;
    if (topology !== "custom" && previousHops?.length && cluster.silent.length) {
      const participants = new Set(
        previousHops.flatMap((h) => [h.nodeId, ...h.uppers.map((upper) => upper.nodeId)]),
      );
      candidates = [...candidates];
      for (const n of cluster.silent)
        if (participants.has(n.id))
          candidates.push({ id: n.id, regionId: n.regionId, upper: false, groupIds: [] });
    }
    const mode = site.settings.mode;
    const enabled = mode !== "off" && !!site.target;
    if (enabled)
      candidates = candidates.map((n) => ({ ...n, upper: n.upper && cluster.online.has(n.id) }));
    const prior = before?.pathState as PathState | null;

    const choice = chooseTiers({
      topology,
      candidates,
      rtt: cluster.rttFor(targetId),
      upperNodeIds: site.settings.upperNodeIds,
      upperNodeGroupIds: site.settings.upperNodeGroupIds,
      previous: !enabled && prior ? null : previousHops,
      hold:
        comparable &&
        (enabled || (!prior && now - before.chosenAt.getTime() < TIER_MIN_RESIDENCE_MS)),
    });
    let pathState: PathState | null = null;
    if (enabled && site.target) {
      const peers = new Map(
        candidates
          .filter((n) => n.upper)
          .map((n) => [n.id, pathTarget(cluster.addresses[n.id] as string, port, n.id, clusterId)]),
      );
      const decision = decidePath({
        now,
        mode,
        settings: { ...site.settings, topology },
        nodes: candidates,
        previous: previousHops,
        base: choice.hops,
        prior,
        origin: pathTarget(site.target.host, site.target.port, "", site.scope),
        peers,
        supported: cluster.supported,
        measurements: cluster.measurements,
        rtt: cluster.rttFor(targetId),
      });
      choice.hops = decision.hops;
      pathState = decision.state;
      for (const [id, targets] of decision.targets) {
        const merged = leases.get(id) ?? new Map<string, ReturnType<typeof pathTarget>>();
        for (const t of targets) merged.set(t.id, t);
        leases.set(id, merged);
      }
    }
    const moved =
      structure(choice.hops) !== structure((before?.hops ?? []) as TierHopModel[]) ||
      !!(prior && pathState && prior.addresses !== pathState.addresses);
    if (moved) changed++;
    if (
      before &&
      !moved &&
      !pathState &&
      !prior &&
      comparable &&
      JSON.stringify(before.hops) === JSON.stringify(choice.hops)
    )
      continue;
    const values = {
      topology,
      pathState,
      hops: choice.hops,
      targetId,
      ...(moved || !comparable ? { chosenAt: new Date(now) } : {}),
    };
    await tx
      .insert(schema.tierSelection)
      .values({ siteId: site.id, ...values })
      .onConflictDoUpdate({ target: schema.tierSelection.siteId, set: values });
  }
  if (cluster)
    for (const n of cluster.nodes) {
      const all = [...(leases.get(n.id)?.values() ?? [])];
      const upper = all.filter((t) => t.upperNodeId);
      const start = upper.length > 3 ? (Math.floor(now / 600000) * 3) % upper.length : 0;
      const tierProbes = [...upper.slice(start), ...upper.slice(0, start)]
        .slice(0, 3)
        .concat(all.filter((t) => !t.upperNodeId).slice(0, 61));
      if (tierProbes.map((t) => t.id).join() !== (n.probes ?? []).map((t) => t.id).join())
        await tx
          .update(schema.nodeConfigStatus)
          .set({ tierProbes })
          .where(eq(schema.nodeConfigStatus.nodeId, n.id));
    }
  if (!cluster)
    await tx
      .update(schema.nodeConfigStatus)
      .set({ tierProbes: [] })
      .where(
        and(
          inArray(
            schema.nodeConfigStatus.nodeId,
            tx
              .select({ id: schema.node.id })
              .from(schema.node)
              .where(eq(schema.node.clusterId, clusterId)),
          ),
          sql`jsonb_array_length(${schema.nodeConfigStatus.tierProbes})>0`,
        ),
      );
  return changed;
}

/** The tiered cache of a cluster for compileNodeConfig (CompileInput.tieredCache). */
export async function loadTieredCacheModel(
  db: Executor,
  clusterId: string,
  now = Date.now(),
): Promise<TieredCacheModel | undefined> {
  const sites = (await loadTierSites(db, clusterId)).filter(tiered);
  if (sites.length === 0) return undefined;
  const global = await getTieredCache(db);
  const selections = await db
    .select()
    .from(schema.tierSelection)
    .where(
      inArray(
        schema.tierSelection.siteId,
        sites.map((s) => s.id),
      ),
    );
  const { addresses } = await loadTierNodes(db, clusterId, now);
  return {
    port: global.port,
    addresses,
    sites: selections.map((row) => ({ siteId: row.siteId, hops: row.hops as TierHopModel[] })),
    latencyTargets: sites.flatMap((s) => (s.target ? [s.target] : [])),
  };
}

/**
 * Every minute: chooses the upper tiers of every cluster with a tiered site
 * again and publishes the clusters where they changed.
 */
export async function selectTiers(db: Database, now = Date.now()): Promise<string[]> {
  const clusters = await db
    .selectDistinct({ id: schema.site.clusterId })
    .from(schema.site)
    .where(eq(schema.site.enabled, true));
  const global = await getTieredCache(db);
  const published: string[] = [];
  for (const { id } of clusters) {
    if (global.topology === "off") {
      const [own] = await db
        .select({ n: sql<number>`count(*)`.mapWith(Number) })
        .from(schema.site)
        .where(and(eq(schema.site.clusterId, id), sql`${schema.site.tieredCache} is not null`));
      const [chosen] = await db
        .select({ n: sql<number>`count(*)`.mapWith(Number) })
        .from(schema.tierSelection)
        .innerJoin(schema.site, eq(schema.site.id, schema.tierSelection.siteId))
        .where(eq(schema.site.clusterId, id));
      if (!own?.n && !chosen?.n) continue;
    }
    await db.transaction(async (tx) => {
      await lockClusterPublish(tx, id);
      const changed = await syncTierSelections(tx, id, now);
      if (changed === 0) return;
      const { created } = await publishRevision(tx, {
        clusterId: id,
        reason: { code: "tier_selection_changed", params: { count: changed } },
        actor: systemActor,
      });
      if (created) published.push(id);
    });
  }
  return published;
}

/**
 * Replaces the console-wide setting and publishes every cluster with a site,
 * since even per-site topologies share its port; audited in the same transaction.
 */
export async function updateTieredCache(
  db: Database,
  input: TieredCacheSettings,
  actor: Actor,
): Promise<TieredCacheSettings> {
  return db.transaction(async (tx) => {
    await lockListenerPorts(tx);
    await assertNoNodeListenerConflict(tx, undefined, [{ start: input.port, end: input.port }]);
    const clusters = await clustersUsingPort(tx, input.port);
    for (const row of await tx.select().from(schema.cluster))
      if (row.l4RelayPool?.port === input.port) clusters.push(row.name);
    if (clusters.length)
      fail("TIER_PORT_IN_USE", `port ${input.port} is a listener or TCP application port`, {
        port: input.port,
        clusters: clusters.slice(0, 5).join(", "),
      });
    return tieredCacheSetting.write(tx, actor, input, {
      afterWrite: async () => {
        const rows = await tx.selectDistinct({ id: schema.site.clusterId }).from(schema.site);
        const published = await publishClusters(
          tx,
          rows.map((r) => r.id),
          { reason: { code: "tiered_cache_updated", params: {} }, actor },
        );
        return { clusters: published.size };
      },
    });
  });
}

/** Clusters whose current configuration listens on `port` (HTTP listeners, TCP applications). */
async function clustersUsingPort(db: Executor, port: number): Promise<string[]> {
  const clusters = await db
    .select({ id: schema.cluster.id, name: schema.cluster.name })
    .from(schema.cluster)
    .orderBy(asc(schema.cluster.name));
  const used: string[] = [];
  for (const cluster of clusters) {
    const latest = await latestRevision(db, cluster.id);
    if (!latest) continue;
    const config = decodeNodeConfig(latest.ir);
    if (
      clusterTcpPorts(config.listeners, config.l4Apps).some((r) => port >= r.start && port <= r.end)
    )
      used.push(cluster.name);
  }
  return used;
}

export async function getSiteTieredCache(
  db: Database,
  id: string,
): Promise<SiteTieredCacheSettings> {
  return readSiteTieredCache((await findSite(db, id)).tieredCache);
}

/** Replaces a site's setting and publishes its cluster; audited with the topology. */
export async function updateSiteTieredCache(
  db: Database,
  input: SiteTieredCacheSettings & { id: string },
  ctx: { actor: Actor },
): Promise<SiteTieredCacheSettings> {
  const { id, ...settings } = input;
  return db.transaction(async (tx) => {
    const site = await findSite(tx, id, true);
    const before = readSiteTieredCache(site.tieredCache);
    const mode = settings.pathQuality?.mode ?? "off";
    const oldMode = before.pathQuality?.mode ?? "off";
    await lockClusterPublish(tx, site.clusterId);
    const topologyChanged =
      before.topology !== settings.topology ||
      before.upperNodeIds.join() !== settings.upperNodeIds.join() ||
      before.upperNodeGroupIds.join() !== settings.upperNodeGroupIds.join();
    if (mode === "auto" && (oldMode === "off" || topologyChanged))
      fail("TIER_OBSERVATION_REQUIRED", "Observe the topology before enabling automatic routing");
    if (mode === "auto" && oldMode === "observe") {
      const [row] = await tx
        .select()
        .from(schema.tierSelection)
        .where(eq(schema.tierSelection.siteId, site.id));
      const state = row?.pathState as PathState | null;
      if (
        state?.mode !== "observe" ||
        Date.now() - state.at > 90_000 ||
        !state.candidates.some(
          (p) =>
            !p.current &&
            freshPath(p, Date.now()) &&
            state.candidates.some(
              (c) => c.from === p.from && c.current && freshPath(c, Date.now()),
            ),
        )
      )
        fail("TIER_OBSERVATION_REQUIRED", "No recent comparable paths");
    }
    await tx
      .update(schema.site)
      .set({
        tieredCache: settings.topology === "inherit" && mode === "off" ? null : settings,
        updatedAt: new Date(),
      })
      .where(eq(schema.site.id, site.id));
    if (!topologyChanged && mode !== "off") {
      await recordAudit(tx, ctx.actor, {
        action: "site.tiered_cache_update",
        targetType: "site",
        targetId: id,
        targetName: site.name,
        metadata: { from: oldMode, to: mode },
      });
      return settings;
    }
    await publishSiteChange(tx, ctx.actor, site, {
      reason: "site_updated",
      action: "site.tiered_cache_update",
      metadata: { from: before.topology, to: settings.topology, mode },
    });
    return settings;
  });
}

function freshPath(path: PathState["candidates"][number], now: number) {
  return (
    path.costMs !== null &&
    path.segments.every((s) => s.measuredAt && now - Date.parse(s.measuredAt) <= 90_000)
  );
}

/** Which node is an upper tier of which for the site, and why. */
export async function tierSelection(
  db: Database,
  id: string,
  now = Date.now(),
): Promise<TierSelection> {
  const site = await findSite(db, id);
  const tierSite = (await loadTierSites(db, site.clusterId)).find((s) => s.id === site.id);
  if (!tierSite) throw new Error(`site ${id} not in its cluster`);
  const cluster = await loadTierNodes(db, site.clusterId, now);
  const [row] = await db
    .select()
    .from(schema.tierSelection)
    .where(eq(schema.tierSelection.siteId, site.id));
  const hops = new Map(((row?.hops ?? []) as TierHopModel[]).map((h) => [h.nodeId, h.uppers]));
  const names = new Map(cluster.nodes.map((n) => [n.id, n.name]));
  let idleReason: TierIdleReason | null = null;
  if (tiered(tierSite) && hops.size === 0) {
    idleReason = chooseTiers({
      topology: tierSite.settings.topology as Exclude<TierTopology, "off">,
      candidates: cluster.candidates,
      rtt: cluster.rttFor(tierSite.target?.id ?? ""),
      upperNodeIds: tierSite.settings.upperNodeIds,
      upperNodeGroupIds: tierSite.settings.upperNodeGroupIds,
    }).idleReason;
  }
  const state = row?.pathState as PathState | null;
  const logs =
    tierSite.settings.mode === "off"
      ? []
      : await db
          .select({
            from: schema.accessLog.nodeId,
            tier: schema.accessLog.tier,
            time: schema.accessLog.time,
          })
          .from(schema.accessLog)
          .where(
            and(
              eq(schema.accessLog.siteId, id),
              ne(schema.accessLog.tier, ""),
              gt(schema.accessLog.time, new Date(now - 300_000)),
            ),
          )
          .orderBy(desc(schema.accessLog.time))
          .limit(32);
  return {
    pathQuality: {
      mode: tierSite.settings.mode,
      policyVersion: 1,
      probeBudget: 3,
      unsupportedNodes: cluster.nodes.filter((n) => !n.features.includes(TIER_PATH_FEATURE)).length,
      evaluatedAt: state ? new Date(state.at).toISOString() : null,
      inputVersion: state?.version ?? null,
      candidates:
        tierSite.settings.mode === "off"
          ? []
          : (state?.candidates.map((p) => ({
              ...p,
              ...(p.costMs !== null && !freshPath(p, now)
                ? {
                    costMs: null,
                    reason: "unknown" as const,
                    segments: p.segments.map((s) =>
                      s.measuredAt && now - Date.parse(s.measuredAt) > 90_000
                        ? { ...s, costMs: null, missing: "stale" as const }
                        : s,
                    ),
                  }
                : {}),
              cooldownSeconds: Math.max(0, p.cooldownSeconds - Math.floor((now - state.at) / 1000)),
            })) ?? []),
      observed: logs.flatMap((r) => {
        if (r.tier === "origin")
          return [
            {
              from: r.from,
              next: null as string | null,
              status: "origin",
              at: r.time.toISOString(),
            },
          ];
        const [next, status] = r.tier.split(" ");
        return next && status && names.has(next)
          ? [{ from: r.from, next, status, at: r.time.toISOString() }]
          : [];
      }),
    },
    topology: tierSite.settings.topology,
    inherited: tierSite.settings.inherited,
    target: tierSite.target ? `${tierSite.target.host}:${tierSite.target.port}` : "",
    idleReason,
    chosenAt: row?.chosenAt.toISOString() ?? null,
    nodes: cluster.nodes.map((n) => ({
      nodeId: n.id,
      nodeName: n.name,
      regionName: n.regionName,
      uppers: (hops.get(n.id) ?? []).map((u) => ({
        nodeId: u.nodeId,
        nodeName: names.get(u.nodeId) ?? u.nodeId,
        reason: u.reason,
        rttMs: u.rttMs,
      })),
    })),
    unsupportedNodes: cluster.nodes.filter(
      (n) => !nodeSupportsFeature(n.features, TIERED_CACHE_FEATURE),
    ).length,
  };
}

const HIT_STATUSES: ReadonlySet<string> = new Set(TIER_HIT_STATUSES);

/** Tier fetches of the site over a range (tier_stats) and the upper tiers' hit ratio. */
export async function tierStats(
  db: Database,
  query: { id: string; range: AnalyticsRange },
  now = Date.now(),
): Promise<TierStats> {
  const site = await findSite(db, query.id);
  const stats = sourceFor(query.range);
  const window = rangeWindow(query.range, now);
  const result = await db.execute<{ key: string; value: string | number }>(
    sql`select entry.key as key, sum(entry.value::numeric)::bigint as value
      from ${stats} cross join lateral jsonb_each_text(${stats.tierStats}) as entry(key, value)
      where ${and(
        eq(stats.siteId, site.id),
        sql`${stats.minute} >= ${window.from.toISOString()}::timestamptz`,
        sql`${stats.minute} < ${window.end.toISOString()}::timestamptz`,
      )}
      group by 1`,
  );
  const fetches: Record<string, number> = {};
  const served: Record<string, number> = {};
  for (const row of result.rows) {
    const value = Number(row.value);
    const status = row.key.slice(2);
    if (row.key.startsWith("f:")) fetches[status] = value;
    else if (row.key.startsWith("v:")) served[status] = value;
  }
  let answered = 0;
  let hits = 0;
  for (const [status, n] of Object.entries(fetches)) {
    if (status === "origin") continue;
    answered += n;
    if (HIT_STATUSES.has(status)) hits += n;
  }
  return {
    fetches,
    served,
    hitRatio: answered > 0 ? hits / answered : null,
    fallbacks: fetches.origin ?? 0,
  };
}

/**
 * Stores a node's round trip times to the latency targets
 * (ReportStatusRequest.tier_latencies). Heartbeats repeat each sample.
 * Smooth fresh successes once (25% weight), bounding the rise from a single spike.
 */
export async function recordTierLatencies(
  tx: Tx | Executor,
  nodeId: string,
  latencies: readonly { targetId: string; rttMs: number; ok: boolean; measuredAt: Date }[],
): Promise<void> {
  const seen = new Map<string, (typeof latencies)[number]>();
  for (const l of latencies) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(l.targetId)) continue;
    const previous = seen.get(l.targetId);
    if (!previous || previous.measuredAt < l.measuredAt) seen.set(l.targetId, l);
  }
  if (seen.size === 0) return;
  await tx
    .delete(schema.tierLatency)
    .where(
      and(
        eq(schema.tierLatency.nodeId, nodeId),
        lt(schema.tierLatency.measuredAt, new Date(Date.now() - 24 * 3600_000)),
      ),
    );
  const rows = [...seen.values()].slice(0, 1024).map((l) => ({
    nodeId,
    targetId: l.targetId,
    rttMs: Math.max(0, Math.min(Math.round(l.rttMs), 600_000)),
    ok: l.ok,
    measuredAt: l.measuredAt,
  }));
  const t = schema.tierLatency;
  await tx
    .insert(t)
    .values(rows)
    .onConflictDoUpdate({
      target: [t.nodeId, t.targetId],
      setWhere: sql`excluded.measured_at > ${t.measuredAt}`,
      set: {
        rttMs: sql`case when ${t.ok} and excluded.ok
          and excluded.measured_at - ${t.measuredAt} < ${TIER_LATENCY_MAX_AGE_MS} * interval '1 millisecond'
          then round(least(0.75 * ${t.rttMs} + 0.25 * excluded.rtt_ms, 1.2 * ${t.rttMs} + 4))
          else excluded.rtt_ms end`,
        ok: sql`excluded.ok`,
        measuredAt: sql`excluded.measured_at`,
      },
    });
}
