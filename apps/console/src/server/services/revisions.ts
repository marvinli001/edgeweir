import { isDeepStrictEqual } from "node:util";
import { clone } from "@bufbuild/protobuf";
import {
  ConfigCapacityError,
  compileNodeConfig,
  decodeNodeConfig,
  encodeNodeConfig,
  ja3Rules,
  MAX_SITES_PER_CLUSTER,
  nodeRequirements,
  StreamPolicyConflict,
  usesChallengeKeys,
} from "@edgeweir/config-compiler";
import {
  BUILTIN_CHALLENGE_FEATURES,
  CHALLENGE_V4_FEATURE,
  JA3_FEATURE,
  OBS_FEATURE,
  type ReasonParams,
  type Revision,
  type RevisionReasonCode,
  reasonText,
  STREAM_POLICIES_FEATURE,
  WAF_CATALOG_VERSION,
  WAF_CATEGORY_FEATURE,
  WAF_OBSERVE_FEATURE,
} from "@edgeweir/contract";
import { type Database, schema } from "@edgeweir/db";
import { type NodeConfig, NodeConfigSchema } from "@edgeweir/proto";
import { and, desc, eq, getTableColumns, inArray, lt, ne, notInArray, or, sql } from "drizzle-orm";
import { fail } from "../lib/errors";
import { CONFIG_CHANNEL } from "../lib/events";
import { lockClusterPublish } from "../lib/locks";
import {
  assertActiveSupport,
  assertNodeFeatures,
  puzzleSupport,
  wafCategoryModes,
} from "../lib/node-features";
import { isOnline } from "../lib/node-online";
import { deleteInBatches } from "../lib/retention";
import { type Actor, recordAudit, systemActor } from "./audit";
import { ensureChallengeKeys } from "./challenge-keys";
import { loadConfigInput } from "./config-input";
import { raisePlatformAlert, resolvePlatformAlert } from "./platform-alerts";
import { currentStable } from "./rollback";
import { ensureSessionTicketKeys } from "./session-ticket-keys";
import { syncTierSelections } from "./tiered-cache";

export type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];
export type Executor = Database | Tx;

/**
 * The account behind a change, recorded as a revision's publisher (the
 * actor a change is published with) and in every `created_by_user_id`: the
 * operator, signed in or with an AccessKey. Service accounts and background
 * jobs are nobody (their ids are not users), which also keeps them behind
 * the capability gate of insertRevision.
 */
export const publisher = (actor: { type: string; id: string }) =>
  actor.type === "user" || actor.type === "api_key" ? actor.id : null;

const REVISION_RETENTION = 200;

type RevisionRow = typeof schema.configRevision.$inferSelect;

/** The columns a Revision is made of: never the configuration (`ir`). */
export const revisionSummaryColumns = {
  clusterId: schema.configRevision.clusterId,
  revision: schema.configRevision.revision,
  contentHash: schema.configRevision.contentHash,
  siteCount: schema.configRevision.siteCount,
  reason: schema.configRevision.reason,
  reasonCode: schema.configRevision.reasonCode,
  reasonParams: schema.configRevision.reasonParams,
  createdAt: schema.configRevision.createdAt,
};

export type RevisionSummary = Pick<RevisionRow, keyof typeof revisionSummaryColumns>;

export function toRevisionDto(row: RevisionSummary): Revision {
  return {
    clusterId: row.clusterId,
    revision: row.revision,
    contentHash: row.contentHash,
    siteCount: row.siteCount,
    reason: row.reason,
    reasonCode: row.reasonCode,
    reasonParams: row.reasonParams,
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * A revision without its configuration (`ir`): what targets, receipts and
 * watch streams compare. Heartbeats read only these columns; the
 * configuration is read where it is shipped or compiled.
 */
export type RevisionHead = Pick<RevisionRow, "revision" | "contentHash" | "createdAt">;
/** What a revision read returns: the whole row (the default) or its head. */
export type RevisionColumns = "row" | "head";
type RevisionOf<C extends RevisionColumns> = C extends "head" ? RevisionHead : RevisionRow;

const revisionColumns = (columns: RevisionColumns | undefined) =>
  columns === "head"
    ? {
        revision: schema.configRevision.revision,
        contentHash: schema.configRevision.contentHash,
        createdAt: schema.configRevision.createdAt,
      }
    : getTableColumns(schema.configRevision);

export async function latestRevision<C extends RevisionColumns = "row">(
  db: Executor,
  clusterId: string,
  columns?: C,
): Promise<RevisionOf<C> | undefined> {
  const [row] = await db
    .select(revisionColumns(columns))
    .from(schema.configRevision)
    .where(eq(schema.configRevision.clusterId, clusterId))
    .orderBy(desc(schema.configRevision.revision))
    .limit(1);
  return row as RevisionOf<C> | undefined;
}

export async function getRevision<C extends RevisionColumns = "row">(
  db: Executor,
  clusterId: string,
  revision: number,
  columns?: C,
): Promise<RevisionOf<C> | undefined> {
  const [row] = await db
    .select(revisionColumns(columns))
    .from(schema.configRevision)
    .where(
      and(
        eq(schema.configRevision.clusterId, clusterId),
        eq(schema.configRevision.revision, revision),
      ),
    );
  return row as RevisionOf<C> | undefined;
}

/** Why a revision is published; rendered per locale in the UI. */
export interface RevisionReason {
  code: RevisionReasonCode;
  params: ReasonParams;
}

// After a downgrade several sites may need separate saves to remove all dependencies.
function onlyRemovesJa3(previous: NodeConfig | undefined, next: NodeConfig) {
  if (!previous?.requiredFeatures.includes(JA3_FEATURE)) return false;
  const references = (config: NodeConfig) =>
    new Map([
      ...ja3Rules(config.platformRules).map((rule) => [rule.id, rule] as const),
      ...config.sites.flatMap((site) =>
        ja3Rules(site.rules, site.cacheRules).map(
          (rule) => [site.id + "/" + rule.id, rule] as const,
        ),
      ),
    ]);
  const old = references(previous);
  const current = references(next);
  return (
    current.size < old.size &&
    [...current].every(([id, rule]) => isDeepStrictEqual(old.get(id), rule))
  );
}

export async function insertRevision(
  tx: Tx,
  clusterId: string,
  build: (revision: bigint) => NodeConfig,
  reason: RevisionReason,
  userId: string | null,
): Promise<{ row: RevisionRow; created: boolean }> {
  const latest = await latestRevision(tx, clusterId);
  // Restoring a database cannot rewind an edge node's durable LKG revision.
  // Even unchanged content needs a fresh revision when a node is ahead.
  const [reported] = await tx
    .select({ revision: sql<number>`coalesce(max(${schema.nodeConfigStatus.appliedRevision}), 0)` })
    .from(schema.nodeConfigStatus)
    .innerJoin(schema.node, eq(schema.node.id, schema.nodeConfigStatus.nodeId))
    .where(
      and(
        eq(schema.node.clusterId, clusterId),
        eq(schema.nodeConfigStatus.revisionReceiptVerified, true),
      ),
    );
  const highest = Math.max(latest?.revision ?? 0, Number(reported?.revision ?? 0));
  if (!Number.isSafeInteger(highest) || highest >= Number.MAX_SAFE_INTEGER)
    throw new Error("configuration revision exhausted");
  const next = BigInt(highest) + 1n;
  let config: NodeConfig;
  try {
    config = build(next);
  } catch (error) {
    if (error instanceof ConfigCapacityError)
      fail("CLUSTER_SITE_LIMIT", "cluster site capacity reached", { limit: MAX_SITES_PER_CLUSTER });
    throw error;
  }
  // Rollback also passes through this guard, rather than only the compiler.
  if (config.sites.length > MAX_SITES_PER_CLUSTER)
    fail("CLUSTER_SITE_LIMIT", "cluster site capacity reached", { limit: MAX_SITES_PER_CLUSTER });
  if (latest && latest.revision >= highest && latest.contentHash === config.contentHash) {
    return { row: latest, created: false };
  }
  const previous = latest && decodeNodeConfig(latest.ir);
  const previousFeatures = new Set(previous ? nodeRequirements(previous) : []);
  if (config.requiredFeatures.includes(CHALLENGE_V4_FEATURE)) {
    const puzzles = (c: NodeConfig | undefined) =>
      new Map(
        c?.sites
          .filter((s) => s.protection?.interactive?.kind === "builtin")
          .map((s) => [s.id, s.protection?.interactive]),
      );
    const old = puzzles(previous);
    const next = puzzles(config);
    // Recovery after capability loss may take one save per site.
    if (next.size >= old.size || [...next].some(([id, p]) => !isDeepStrictEqual(p, old.get(id))))
      await puzzleSupport(tx, [clusterId], true);
  }
  if (config.requiredFeatures.includes(JA3_FEATURE) && !onlyRemovesJa3(previous, config))
    await assertNodeFeatures(tx, [clusterId], [JA3_FEATURE], "Active nodes lack JA3 support");
  if (config.requiredFeatures.includes(OBS_FEATURE)) {
    const old = new Map(
      previous?.sites.flatMap(
        (s) => s.originPool?.origins.map((o) => [o.id, o.obs] as const) ?? [],
      ),
    );
    if (
      config.sites.some((s) =>
        s.originPool?.origins.some((o) => o.obs && !isDeepStrictEqual(o.obs, old.get(o.id))),
      )
    )
      await assertActiveSupport(tx, clusterId, OBS_FEATURE);
  }
  if (config.requiredFeatures.includes(STREAM_POLICIES_FEATURE)) {
    const old = new Map(previous?.sites.map((s) => [s.id, s.originPool?.streamPolicies]));
    if (
      config.sites.some(
        (s) =>
          s.originPool?.streamPolicies.length &&
          JSON.stringify(old.get(s.id)) !== JSON.stringify(s.originPool.streamPolicies),
      )
    )
      await assertActiveSupport(tx, clusterId);
  }
  // A second site or a rollback can change policy without adding a cluster feature.
  if (config.requiredFeatures.includes(WAF_CATEGORY_FEATURE)) {
    const old = new Map(previous?.sites.map((site) => [site.id, site.waf?.categoryPolicy]));
    const changed = config.sites.flatMap(({ id, waf }) => {
      const policy = waf?.categoryPolicy;
      if (!policy || JSON.stringify(old.get(id)) === JSON.stringify(policy)) return [];
      if (policy.catalogVersion !== WAF_CATALOG_VERSION)
        fail("WAF_CATALOG_MISMATCH", "Reload the WAF catalog");
      return policy.overrides;
    });
    if (changed.length) {
      const modes: string[] = await wafCategoryModes(tx, clusterId);
      if (changed.some(({ mode }) => !modes.includes(mode)))
        fail("WAF_CATEGORY_UNAVAILABLE", "Active nodes do not support this WAF category mode");
    }
  }
  const addedFeatures = nodeRequirements(config).filter(
    (feature) => !previousFeatures.has(feature),
  );
  // Imports, site activation and rollback can introduce GeoIP requirements too.
  // Check additions only so removing unsupported settings can restore delivery.
  await assertNodeFeatures(
    tx,
    [clusterId],
    userId &&
      !["site_template_applied", "sites_template_applied", "site_template_restored"].includes(
        reason.code,
      )
      ? addedFeatures.filter(
          (feature) =>
            feature.startsWith("geoip-") ||
            feature === "extensions-cache-only-v1" ||
            feature === WAF_CATEGORY_FEATURE ||
            feature === WAF_OBSERVE_FEATURE,
        )
      : addedFeatures,
    "cluster nodes do not support this change",
  );
  const [row] = await tx
    .insert(schema.configRevision)
    .values({
      clusterId,
      revision: Number(next),
      contentHash: config.contentHash,
      ir: encodeNodeConfig(config),
      siteCount: config.sites.length,
      reason: reasonText(reason.code, reason.params),
      reasonCode: reason.code,
      reasonParams: reason.params,
      createdByUserId: userId,
    })
    .returning();
  if (!row) throw new Error("failed to insert revision");
  // Delivered to every console instance when the transaction commits.
  await tx.execute(
    sql`select pg_notify(${CONFIG_CHANNEL}, ${JSON.stringify({
      clusterId,
      revision: row.revision,
      contentHash: row.contentHash,
    })})`,
  );
  return { row, created: true };
}

/** The build of fixed content (a rollback, a restored stable revision): a copy numbered `revision`. */
export const prebuilt = (content: NodeConfig) => (revision: bigint) => {
  const config = clone(NodeConfigSchema, content);
  config.revision = revision;
  return config;
};

export interface PublishOptions {
  reason: RevisionReason;
  /** Who publishes (systemActor for background jobs); the revision records publisher(actor). */
  actor: Actor;
  /**
   * The site the change is about: its stored rules must compile
   * (RULE_INVALID). Elsewhere a rule the current validator refuses keeps
   * its last compiled form and raises the platform alert config_rule_invalid.
   */
  site?: string;
}

/**
 * Compiles the cluster's current sites into a NodeConfig and stores it as the
 * next revision. Identical content does not produce a new revision.
 * Must run inside a transaction; serialised per cluster with an advisory lock.
 */
export async function publishRevision(
  tx: Tx,
  opts: PublishOptions & { clusterId: string },
): Promise<{ row: RevisionRow; created: boolean }> {
  await lockClusterPublish(tx, opts.clusterId);
  // The minute job already chose the routes under this same publish lock.
  if (opts.reason.code !== "tier_selection_changed") await syncTierSelections(tx, opts.clusterId);
  const input = await loadConfigInput(tx, opts.clusterId, { site: opts.site });
  // A cluster gets its challenge keys the first time its configuration uses
  // challenges or session affinity.
  const challengeKeys = usesChallengeKeys(input)
    ? await ensureChallengeKeys(tx, opts.clusterId)
    : [];
  // Its session ticket keys the first time it serves a site with a certificate.
  const sessionTicketKeys = input.sites.some((site) => site.enabled && site.certificateId)
    ? await ensureSessionTicketKeys(tx, opts.clusterId)
    : [];
  const build = (revision: bigint) => {
    try {
      return compileNodeConfig({ ...input, challengeKeys, sessionTicketKeys }, revision);
    } catch (error) {
      if (error instanceof StreamPolicyConflict)
        fail("STREAM_POLICY_CONFLICT", error.message, error.conflict);
      throw error;
    }
  };
  const userId = publisher(opts.actor);
  const rollout = await loadRollout(tx, opts.clusterId);
  if (!rollout?.enabled) return insertRevision(tx, opts.clusterId, build, opts.reason, userId);
  return publishThroughCanary(tx, rollout, build, opts.reason, userId);
}

/**
 * Publishes several clusters in one transaction: each once, in cluster id
 * order, the order in which every transaction takes their publish locks.
 */
export async function publishClusters(
  tx: Tx,
  clusterIds: Iterable<string>,
  opts: PublishOptions,
): Promise<Map<string, Awaited<ReturnType<typeof publishRevision>>>> {
  const results = new Map<string, Awaited<ReturnType<typeof publishRevision>>>();
  for (const clusterId of [...new Set(clusterIds)].sort())
    results.set(clusterId, await publishRevision(tx, { clusterId, ...opts }));
  return results;
}

type RolloutRow = typeof schema.clusterRollout.$inferSelect;

export async function loadRollout(
  db: Executor,
  clusterId: string,
): Promise<RolloutRow | undefined> {
  const [row] = await db
    .select()
    .from(schema.clusterRollout)
    .where(eq(schema.clusterRollout.clusterId, clusterId));
  return row;
}

export async function updateRollout(
  tx: Executor,
  clusterId: string,
  values: Partial<Omit<RolloutRow, "clusterId">>,
) {
  await tx
    .update(schema.clusterRollout)
    .set({ ...values, updatedAt: new Date() })
    .where(eq(schema.clusterRollout.clusterId, clusterId));
}

/**
 * The revisions nodes of a cluster get: the candidate (if any) goes to the
 * canary nodes of the running window that are still active, every other
 * node gets the stable one.
 */
export interface RolloutTargets<R = RevisionRow> {
  stable: R | undefined;
  candidate: R | undefined;
  canaryNodeIds: Set<string>;
}

export async function rolloutTargets<C extends RevisionColumns = "row">(
  db: Executor,
  clusterId: string,
  columns?: C,
): Promise<RolloutTargets<RevisionOf<C>>> {
  const rollout = await loadRollout(db, clusterId);
  const latest = await latestRevision(db, clusterId, columns);
  if (!rollout?.enabled) return { stable: latest, candidate: undefined, canaryNodeIds: new Set() };
  const stable =
    rollout.stableRevision === null
      ? latest
      : ((await getRevision(db, clusterId, rollout.stableRevision, columns)) ?? latest);
  const candidate =
    rollout.candidateRevision === null
      ? undefined
      : await getRevision(db, clusterId, rollout.candidateRevision, columns);
  const nodes =
    candidate && rollout.canaryNodeIds.length
      ? await db
          .select({ id: schema.node.id })
          .from(schema.node)
          .where(
            and(
              inArray(schema.node.id, rollout.canaryNodeIds),
              eq(schema.node.clusterId, clusterId),
              eq(schema.node.status, "active"),
            ),
          )
      : [];
  return { stable, candidate, canaryNodeIds: new Set(nodes.map((n) => n.id)) };
}

/**
 * A node's target. Canary nodes are those of the window, not the current
 * members of canary groups: a node that leaves the group keeps the
 * candidate it may already run (nodes never apply a lower revision), and
 * one that joins waits for the next window.
 */
export function targetFor<R>(node: { id: string }, targets: RolloutTargets<R>): R | undefined {
  if (targets.candidate && targets.canaryNodeIds.has(node.id)) return targets.candidate;
  return targets.stable;
}

/** Serialize admission with publication, including a candidate not yet on stable nodes. */
export async function missingAdmissionFeature(
  tx: Tx,
  clusterId: string,
  supported: readonly string[],
) {
  if (!supported.includes("defense-v1")) {
    await lockClusterPublish(tx, clusterId);
    const p = schema.defensePolicy;
    const [active] = await tx
      .select({ id: p.siteId })
      .from(p)
      .where(
        and(
          eq(p.clusterId, clusterId),
          eq(p.paused, false),
          sql`${p.settings}->>'action' <> 'observe'`,
        ),
      )
      .limit(1);
    if (active) return "defense-v1";
  }
  const missing = [
    OBS_FEATURE,
    STREAM_POLICIES_FEATURE,
    JA3_FEATURE,
    ...BUILTIN_CHALLENGE_FEATURES,
  ].filter((f) => !supported.includes(f));
  if (!missing.length) return;
  await lockClusterPublish(tx, clusterId);
  const { stable, candidate } = await rolloutTargets(tx, clusterId);
  for (const row of [stable, candidate]) {
    if (!row) continue;
    const required = decodeNodeConfig(row.ir).requiredFeatures;
    const feature = missing.find(
      (f) =>
        required.includes(f) &&
        (f === OBS_FEATURE ||
          f === STREAM_POLICIES_FEATURE ||
          f === JA3_FEATURE ||
          required.includes(CHALLENGE_V4_FEATURE)),
    );
    if (feature) return feature;
  }
}

/** The revision a node should run (its target), per the cluster's rollout. */
export async function nodeTarget<C extends RevisionColumns = "row">(
  db: Executor,
  node: { id: string; clusterId: string },
  columns?: C,
): Promise<RevisionOf<C> | undefined> {
  return targetFor(node, await rolloutTargets(db, node.clusterId, columns));
}

/** Tells every console instance's watch streams of the cluster to re-read their targets. */
export async function notifyClusterTargets(tx: Executor, clusterId: string) {
  const latest = await latestRevision(tx, clusterId);
  if (!latest) return;
  await tx.execute(
    sql`select pg_notify(${CONFIG_CHANNEL}, ${JSON.stringify({
      clusterId,
      revision: latest.revision,
      contentHash: latest.contentHash,
    })})`,
  );
}

/** Active canary-group nodes of a cluster that are online now. */
async function onlineCanaryNodes(tx: Executor, clusterId: string, now = Date.now()) {
  const rows = await tx
    .select({ id: schema.node.id, name: schema.node.name, lastSeenAt: schema.node.lastSeenAt })
    .from(schema.node)
    .innerJoin(schema.nodeGroup, eq(schema.nodeGroup.id, schema.node.nodeGroupId))
    .where(
      and(
        eq(schema.node.clusterId, clusterId),
        eq(schema.node.status, "active"),
        eq(schema.nodeGroup.isCanary, true),
      ),
    );
  return rows.filter((n) => isOnline(n.lastSeenAt, now));
}

/**
 * Publishing with the configuration canary on. What does not wait for a
 * canary (currentStable: ACME challenges, sites taken offline, removed
 * domains, renewed certificates, challenge keys, Under Attack) goes into
 * the stable revision of every node at once; when that is the
 * whole change, the change is the new stable revision. Without an online
 * canary node the change goes to every node too (audited and alerted).
 * Otherwise the change becomes the candidate for the canary nodes. A
 * candidate replaced during its window keeps the window's start and nodes,
 * so frequent publications cannot hold back the other nodes forever.
 */
async function publishThroughCanary(
  tx: Tx,
  rollout: RolloutRow,
  build: (revision: bigint) => NodeConfig,
  reason: RevisionReason,
  userId: string | null,
): Promise<{ row: RevisionRow; created: boolean }> {
  const clusterId = rollout.clusterId;
  const preview = previewConfig(build);
  const stable =
    (rollout.stableRevision !== null
      ? await getRevision(tx, clusterId, rollout.stableRevision)
      : undefined) ?? (await latestRevision(tx, clusterId));
  if (!stable) return insertRevision(tx, clusterId, build, reason, userId);
  const patched = await currentStable(
    tx,
    clusterId,
    decodeNodeConfig(stable.ir),
    preview.httpChallenges,
  );
  const now = new Date();
  if (preview.contentHash === patched.contentHash) {
    const result = await insertRevision(tx, clusterId, build, reason, userId);
    if (result.row.revision !== stable.revision || rollout.candidateRevision !== null)
      await updateRollout(tx, clusterId, {
        stableRevision: result.row.revision,
        candidateRevision: null,
        ...(rollout.candidateRevision !== null
          ? {
              state: "idle",
              outcome: "withdrawn",
              lastCandidateRevision: rollout.candidateRevision,
              finishedAt: now,
            }
          : {}),
      });
    return result;
  }
  // A running window keeps its canary nodes: they may already run its candidate.
  const running = rollout.candidateRevision !== null;
  const canary = running ? [] : await onlineCanaryNodes(tx, clusterId, now.getTime());
  if (!running && canary.length === 0) {
    const result = await insertRevision(tx, clusterId, build, reason, userId);
    if (result.created) {
      await updateRollout(tx, clusterId, {
        stableRevision: result.row.revision,
        candidateRevision: null,
        lastCandidateRevision: rollout.candidateRevision,
        state: "direct",
        outcome: "no_canary",
        windowStartedAt: null,
        canaryNodeIds: [],
        finishedAt: now,
      });
      const [cluster] = await tx
        .select({ name: schema.cluster.name })
        .from(schema.cluster)
        .where(eq(schema.cluster.id, clusterId));
      await recordAudit(tx, systemActor, {
        action: "cluster.rollout_direct",
        targetType: "cluster",
        targetId: clusterId,
        targetName: cluster?.name ?? "",
        metadata: { revision: result.row.revision, reason: "no_canary" },
      });
      await raisePlatformAlert(tx, "config_rollout_no_canary", clusterId, cluster?.name ?? "", now);
    }
    return result;
  }
  if (patched.contentHash !== stable.contentHash) {
    const restabled = await insertRevision(tx, clusterId, prebuilt(patched), reason, userId);
    await updateRollout(tx, clusterId, { stableRevision: restabled.row.revision });
  }
  const result = await insertRevision(tx, clusterId, build, reason, userId);
  if (result.created || !running) {
    await updateRollout(tx, clusterId, {
      candidateRevision: result.row.revision,
      state: "canary",
      ...(running ? {} : { windowStartedAt: now, canaryNodeIds: canary.map((n) => n.id) }),
      outcome: "",
      finishedAt: null,
    });
    const [cluster] = await tx
      .select({ name: schema.cluster.name })
      .from(schema.cluster)
      .where(eq(schema.cluster.id, clusterId));
    await resolvePlatformAlert(tx, "config_rollout_no_canary", clusterId, cluster?.name ?? "", now);
  }
  return result;
}

/** The compiled content (revision 0) of a build, with capacity errors as API errors. */
function previewConfig(build: (revision: bigint) => NodeConfig): NodeConfig {
  try {
    return build(0n);
  } catch (error) {
    if (error instanceof ConfigCapacityError)
      fail("CLUSTER_SITE_LIMIT", "cluster site capacity reached", { limit: MAX_SITES_PER_CLUSTER });
    throw error;
  }
}

/** Revisions published only to carry ACME HTTP-01 challenges. */
const CHALLENGE_REASON: RevisionReasonCode = "acme_challenge_updated";
/** How long a challenge revision that is no longer current is kept. */
const CHALLENGE_REVISION_TTL = 3_600_000;

/**
 * Deletes revisions beyond the retention window, keeping the newest `keep`.
 * Challenge revisions do not count (each issuance publishes one; a batch
 * of issuances would push the rollback history out) and go when an hour
 * old, unless current: their challenges expire within minutes and a
 * rollback never restores them.
 */
export async function pruneRevisions(
  db: Executor,
  keep = REVISION_RETENTION,
  now = Date.now(),
): Promise<number> {
  const clusters = await db.select({ id: schema.cluster.id }).from(schema.cluster);
  let removed = 0;
  for (const { id } of clusters) {
    const latest = await latestRevision(db, id, "head");
    if (!latest) continue;
    // The stable and candidate revisions of a rollout are kept however old they are.
    const rollout = await loadRollout(db, id);
    const pinned = [latest.revision, rollout?.stableRevision, rollout?.candidateRevision].filter(
      (r): r is number => typeof r === "number",
    );
    const [oldestKept] = await db
      .select({ revision: schema.configRevision.revision })
      .from(schema.configRevision)
      .where(
        and(
          eq(schema.configRevision.clusterId, id),
          ne(schema.configRevision.reasonCode, CHALLENGE_REASON),
        ),
      )
      .orderBy(desc(schema.configRevision.revision))
      .offset(keep - 1)
      .limit(1);
    removed += await deleteInBatches(
      db,
      schema.configRevision,
      and(
        eq(schema.configRevision.clusterId, id),
        notInArray(schema.configRevision.revision, pinned),
        or(
          oldestKept ? lt(schema.configRevision.revision, oldestKept.revision) : undefined,
          and(
            eq(schema.configRevision.reasonCode, CHALLENGE_REASON),
            lt(schema.configRevision.createdAt, new Date(now - CHALLENGE_REVISION_TTL)),
          ),
        ),
      ),
    );
  }
  return removed;
}
