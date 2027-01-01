import { decodeNodeConfig } from "@edgeweir/config-compiler";
import type { Cluster, Revision, RollbackPreview } from "@edgeweir/contract";
import { type Database, schema } from "@edgeweir/db";
import { and, asc, count, desc, eq, ne, sql } from "drizzle-orm";
import { fail } from "../lib/errors";
import { lockClusterScheduling, lockListenerPorts } from "../lib/locks";
import { type Actor, recordAudit } from "./audit";
import { siteChanges } from "./config-changes";
import { assertBindingReleased } from "./dns";
import {
  assertNodeExtensionClusterReleased,
  validateEnabledNodeExtensions,
} from "./extension-node-settings";
import {
  addressPolicyKey,
  addressReferences,
  readAddressPolicy,
  writeAddressPolicy,
} from "./node-addresses";
import { isOnline, onlineWindowSeconds } from "./nodes";
import { resolvePlatformAlert } from "./platform-alerts";
import {
  type Executor,
  latestRevision,
  publishRevision,
  revisionSummaryColumns,
  rolloutTargets,
  type Tx,
  targetFor,
  toRevisionDto,
} from "./revisions";
import { rollbackContent, rollbackToRevision } from "./rollback";

/**
 * Online active nodes of a cluster, and how many of them run their target
 * revision: the stable one, or the candidate on the canary nodes of a
 * running window (nodes never apply a lower revision, so a higher one counts).
 */
async function clusterDelivery(db: Executor, clusterId: string, now = Date.now()) {
  const rows = await db
    .select({
      id: schema.node.id,
      lastSeenAt: schema.node.lastSeenAt,
      appliedRevision: schema.nodeConfigStatus.appliedRevision,
    })
    .from(schema.node)
    .leftJoin(schema.nodeConfigStatus, eq(schema.nodeConfigStatus.nodeId, schema.node.id))
    .where(and(eq(schema.node.clusterId, clusterId), eq(schema.node.status, "active")));
  const live = rows.filter((n) => isOnline(n.lastSeenAt, now));
  if (!live.length) return { live: 0, applied: 0 };
  const targets = await rolloutTargets(db, clusterId, "head");
  const applied = live.filter((n) => {
    const target = targetFor(n, targets);
    return !!target && (n.appliedRevision ?? 0) >= target.revision;
  }).length;
  return { live: live.length, applied };
}

function nodeCounts() {
  const since = sql`now() - make_interval(secs => ${onlineWindowSeconds()})`;
  return {
    nodeCount: count().as("node_count"),
    onlineNodeCount: sql<number>`count(*) filter (where ${schema.node.lastSeenAt} > ${since})`
      .mapWith(Number)
      .as("online_node_count"),
  };
}

async function clusterCounts(db: Executor, id: string) {
  const [nodes] = await db
    .select(nodeCounts())
    .from(schema.node)
    .where(eq(schema.node.clusterId, id));
  const [sites] = await db
    .select({ n: count() })
    .from(schema.site)
    .where(eq(schema.site.clusterId, id));
  return {
    nodeCount: nodes?.nodeCount ?? 0,
    onlineNodeCount: nodes?.onlineNodeCount ?? 0,
    siteCount: sites?.n ?? 0,
  };
}

async function toClusterDto(
  db: Executor,
  row: typeof schema.cluster.$inferSelect,
  counts?: Pick<Cluster, "nodeCount" | "onlineNodeCount" | "siteCount">,
): Promise<Cluster> {
  const totals = counts ?? (await clusterCounts(db, row.id));
  const [latest] = await db
    .select(revisionSummaryColumns)
    .from(schema.configRevision)
    .where(eq(schema.configRevision.clusterId, row.id))
    .orderBy(desc(schema.configRevision.revision))
    .limit(1);
  const delivery = await clusterDelivery(db, row.id);
  return {
    id: row.id,
    ...(await readAddressPolicy(db, row.id)),
    addressReferences: await addressReferences(db, row.id),
    name: row.name,
    description: row.description,
    nodeCount: totals.nodeCount,
    onlineNodeCount: totals.onlineNodeCount,
    liveNodeCount: delivery.live,
    appliedNodeCount: delivery.applied,
    siteCount: totals.siteCount,
    latestRevision: latest ? toRevisionDto(latest) : null,
    clientIpMode: row.clientIp?.mode ?? "direct",
    cache: { maxSizeGb: row.cacheMaxSizeGb, inactiveDays: row.cacheInactiveDays },
    createdAt: row.createdAt.toISOString(),
  };
}

export async function listClusters(db: Database): Promise<Cluster[]> {
  // Aggregate separately so each site does not multiply the node counts.
  const nodes = db
    .select({ clusterId: schema.node.clusterId, ...nodeCounts() })
    .from(schema.node)
    .groupBy(schema.node.clusterId)
    .as("nodes");
  const sites = db
    .select({ clusterId: schema.site.clusterId, siteCount: count().as("site_count") })
    .from(schema.site)
    .groupBy(schema.site.clusterId)
    .as("sites");
  const rows = await db
    .select({
      cluster: schema.cluster,
      nodeCount: nodes.nodeCount,
      onlineNodeCount: nodes.onlineNodeCount,
      siteCount: sites.siteCount,
    })
    .from(schema.cluster)
    .leftJoin(nodes, eq(nodes.clusterId, schema.cluster.id))
    .leftJoin(sites, eq(sites.clusterId, schema.cluster.id))
    .orderBy(asc(schema.cluster.createdAt));
  return Promise.all(
    rows.map((r) =>
      toClusterDto(db, r.cluster, {
        nodeCount: r.nodeCount ?? 0,
        onlineNodeCount: r.onlineNodeCount ?? 0,
        siteCount: r.siteCount ?? 0,
      }),
    ),
  );
}

async function findCluster(db: Executor, id: string) {
  const [row] = await db.select().from(schema.cluster).where(eq(schema.cluster.id, id));
  if (!row) fail("CLUSTER_NOT_FOUND", "cluster not found");
  return row;
}

export async function getCluster(db: Database, id: string): Promise<Cluster> {
  return toClusterDto(db, await findCluster(db, id));
}

export async function assertClusterExists(db: Executor, id: string) {
  const [row] = await db
    .select({ id: schema.cluster.id })
    .from(schema.cluster)
    .where(eq(schema.cluster.id, id));
  if (!row) fail("CLUSTER_NOT_FOUND", "cluster not found");
}

async function assertNameFree(db: Executor, name: string, exceptId?: string) {
  const [existing] = await db
    .select({ id: schema.cluster.id })
    .from(schema.cluster)
    .where(
      and(eq(schema.cluster.name, name), exceptId ? ne(schema.cluster.id, exceptId) : undefined),
    );
  if (existing) fail("CLUSTER_NAME_TAKEN", `cluster name already exists: ${name}`, { name });
}

/** Creates a cluster with its default node group and publishes revision 1. */
export async function createClusterTx(
  tx: Tx,
  input: { name: string; description: string; maxBackupLevel?: number },
  actor: Actor,
) {
  await lockListenerPorts(tx);
  await assertNameFree(tx, input.name);
  const [row] = await tx
    .insert(schema.cluster)
    .values({ name: input.name, description: input.description })
    .returning();
  if (!row) throw new Error("cluster insert failed");
  if (input.maxBackupLevel !== undefined)
    await writeAddressPolicy(tx, row.id, input.maxBackupLevel);
  await validateEnabledNodeExtensions(tx);
  await tx.insert(schema.nodeGroup).values({ clusterId: row.id, name: "default", isDefault: true });
  await publishRevision(tx, {
    clusterId: row.id,
    reason: { code: "cluster_created", params: { cluster: row.name } },
    actor,
  });
  await recordAudit(tx, actor, {
    action: "cluster.create",
    targetType: "cluster",
    targetId: row.id,
    targetName: row.name,
    metadata: { name: row.name, maxBackupLevel: input.maxBackupLevel ?? 2 },
  });
  return row;
}

export async function createCluster(
  db: Database,
  input: { name: string; description: string; maxBackupLevel?: number },
  actor: Actor,
): Promise<Cluster> {
  const row = await db.transaction((tx) => createClusterTx(tx, input, actor));
  return toClusterDto(db, row);
}

export async function updateCluster(
  db: Database,
  input: {
    id: string;
    name?: string;
    description?: string;
    maxBackupLevel?: number;
    expectedAddressPolicyVersion?: string;
  },
  actor: Actor,
): Promise<Cluster> {
  const row = await db.transaction(async (tx) => {
    await lockClusterScheduling(tx, input.id);
    const before = await findCluster(tx, input.id);
    const policy = await readAddressPolicy(tx, before.id);
    if (input.maxBackupLevel !== undefined) {
      if (input.expectedAddressPolicyVersion !== policy.addressPolicyVersion)
        fail("NODE_ADDRESS_CONFLICT", "refresh the cluster before changing its address limit");
      const level = input.maxBackupLevel;
      if (level < policy.maxBackupLevel) {
        const ref = (await addressReferences(tx, input.id)).find((a) => a.level > level);
        if (ref)
          fail("NODE_ADDRESS_LIMIT", "move higher addresses before lowering the limit", {
            node: ref.node,
            level: ref.level,
          });
      }
      if (level !== policy.maxBackupLevel) await writeAddressPolicy(tx, before.id, level);
    }
    if (input.name !== undefined) await assertNameFree(tx, input.name, input.id);
    const [updated] = await tx
      .update(schema.cluster)
      .set({
        updatedAt: new Date(),
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
      })
      .where(eq(schema.cluster.id, input.id))
      .returning();
    if (!updated) throw new Error("cluster update failed");
    await recordAudit(tx, actor, {
      action: "cluster.update",
      targetType: "cluster",
      targetId: updated.id,
      targetName: updated.name,
      metadata: {
        from: {
          name: before.name,
          description: before.description,
          maxBackupLevel: policy.maxBackupLevel,
        },
        ...input,
      },
    });
    return updated;
  });
  return toClusterDto(db, row);
}

/**
 * Sets the cluster's cache zone (size on every node, inactive time),
 * publishes the cluster (nodes rewrite proxy_cache_path and reload nginx)
 * and audits the change.
 */
export async function setClusterCache(
  db: Database,
  input: { id: string; maxSizeGb: number; inactiveDays: number },
  actor: Actor,
): Promise<Cluster> {
  const row = await db.transaction(async (tx) => {
    const before = await findCluster(tx, input.id);
    const [updated] = await tx
      .update(schema.cluster)
      .set({ cacheMaxSizeGb: input.maxSizeGb, cacheInactiveDays: input.inactiveDays })
      .where(eq(schema.cluster.id, input.id))
      .returning();
    if (!updated) throw new Error("cluster update failed");
    const { row: revision } = await publishRevision(tx, {
      clusterId: updated.id,
      reason: { code: "cluster_cache_updated", params: {} },
      actor,
    });
    await recordAudit(tx, actor, {
      action: "cluster.cache_update",
      targetType: "cluster",
      targetId: updated.id,
      targetName: updated.name,
      metadata: {
        from: { maxSizeGb: before.cacheMaxSizeGb, inactiveDays: before.cacheInactiveDays },
        to: { maxSizeGb: input.maxSizeGb, inactiveDays: input.inactiveDays },
        revision: revision.revision,
      },
    });
    return updated;
  });
  return toClusterDto(db, row);
}

/** Deletes an empty cluster after explicit extension targets and DNS bindings are released. */
export async function deleteCluster(db: Database, id: string, actor: Actor): Promise<void> {
  await db.transaction(async (tx) => {
    await lockListenerPorts(tx);
    await lockClusterScheduling(tx, id);
    const row = await findCluster(tx, id);
    const [nodes] = await tx
      .select({ n: count() })
      .from(schema.node)
      .where(eq(schema.node.clusterId, id));
    const [sites] = await tx
      .select({ n: count() })
      .from(schema.site)
      .where(eq(schema.site.clusterId, id));
    const nodeCount = nodes?.n ?? 0;
    const siteCount = sites?.n ?? 0;
    if (nodeCount > 0 || siteCount > 0) {
      fail("CLUSTER_NOT_EMPTY", `cluster still has ${nodeCount} node(s) and ${siteCount} site(s)`, {
        nodes: nodeCount,
        sites: siteCount,
      });
    }
    await assertNodeExtensionClusterReleased(tx, id);
    await assertBindingReleased(tx, id);
    // The cluster's platform alerts end with it (nothing would resolve them later).
    for (const kind of [
      "config_rollout_failed",
      "config_rollout_no_canary",
      "dns_mass_removal_blocked",
      "dns_reconcile_failed",
    ] as const)
      await resolvePlatformAlert(tx, kind, id, row.name);
    await tx
      .delete(schema.systemSetting)
      .where(eq(schema.systemSetting.key, addressPolicyKey(row.id)));
    await tx.delete(schema.cluster).where(eq(schema.cluster.id, id));
    await recordAudit(tx, actor, {
      action: "cluster.delete",
      targetType: "cluster",
      targetId: id,
      targetName: row.name,
      metadata: { name: row.name },
    });
  });
}

/**
 * Publishes the content of an older revision as the cluster's next revision
 * and audits it in the same transaction (nothing is written when the
 * revision does not exist).
 */
/** Thrown to roll the preview's transaction back once it holds the result. */
class PreviewDone extends Error {
  constructor(readonly preview: RollbackPreview) {
    super("rollback preview");
  }
}

/**
 * What rolling back to `revision` would publish, against the latest
 * revision. The content is built as the rollback builds it, in a
 * transaction that is rolled back: nothing it writes persists.
 */
export async function previewRollback(
  db: Database,
  input: { id: string; revision: number },
): Promise<RollbackPreview> {
  try {
    await db.transaction(async (tx) => {
      const cluster = await findCluster(tx, input.id);
      const content = await rollbackContent(tx, cluster.id, input.revision);
      if (!content) fail("REVISION_NOT_FOUND", "revision not found");
      const latest = await latestRevision(tx, cluster.id);
      throw new PreviewDone({
        revision: input.revision,
        currentRevision: latest?.revision ?? null,
        unchanged: latest?.contentHash === content.contentHash,
        sites: siteChanges(latest ? decodeNodeConfig(latest.ir) : undefined, content),
      });
    });
  } catch (error) {
    if (error instanceof PreviewDone) return error.preview;
    throw error;
  }
  throw new Error("rollback preview ended without a result");
}

export async function rollbackCluster(
  db: Database,
  input: { id: string; revision: number },
  actor: Actor,
): Promise<Revision> {
  return db.transaction(async (tx) => {
    const cluster = await findCluster(tx, input.id);
    const result = await rollbackToRevision(tx, {
      clusterId: cluster.id,
      revision: input.revision,
      actor,
    });
    if (!result) fail("REVISION_NOT_FOUND", "revision not found");
    await recordAudit(tx, actor, {
      action: "cluster.rollback",
      targetType: "cluster",
      targetId: cluster.id,
      targetName: cluster.name,
      metadata: {
        toRevision: input.revision,
        revision: result.row.revision,
        contentHash: result.row.contentHash,
        // false: the target's content is already the latest revision.
        created: result.created,
      },
    });
    return toRevisionDto(result.row);
  });
}

/** The cluster a new site lands on when none is specified: the oldest cluster. */
export async function defaultClusterId(db: Executor): Promise<string> {
  const [row] = await db
    .select({ id: schema.cluster.id })
    .from(schema.cluster)
    .orderBy(asc(schema.cluster.createdAt))
    .limit(1);
  if (!row) fail("NO_CLUSTER", "no cluster exists yet");
  return row.id;
}
