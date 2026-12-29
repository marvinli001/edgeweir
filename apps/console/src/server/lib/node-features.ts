import {
  BUILTIN_CHALLENGE_FEATURES,
  nodeSupportsFeature,
  STREAM_POLICIES_FEATURE,
  WAF_CATEGORY_FEATURE,
  WAF_OBSERVE_FEATURE,
  type WafCategoryMode,
} from "@edgeweir/contract";
import { schema } from "@edgeweir/db";
import { and, asc, eq, inArray } from "drizzle-orm";
import type { Executor } from "../services/revisions";
import { fail } from "./errors";

export async function wafCategoryModes(
  tx: Executor,
  clusterId: string,
): Promise<WafCategoryMode[]> {
  const nodes = await tx
    .select({ features: schema.node.supportedFeatures })
    .from(schema.node)
    .where(and(eq(schema.node.clusterId, clusterId), eq(schema.node.status, "active")));
  const all = (feature: string) => nodes.every((n) => nodeSupportsFeature(n.features, feature));
  if (!nodes.length || !all("modsecurity-v1") || !all(WAF_CATEGORY_FEATURE)) return [];
  return all(WAF_OBSERVE_FEATURE) ? ["standard", "strict", "observe"] : ["standard", "strict"];
}

/** A new puzzle needs a positive capability report in every affected cluster. */
export async function puzzleSupport(db: Executor, clusterIds: string[], required = false) {
  const nodes = await db
    .select({
      name: schema.node.name,
      cluster: schema.node.clusterId,
      features: schema.node.supportedFeatures,
    })
    .from(schema.node)
    .where(
      and(
        eq(schema.node.status, "active"),
        clusterIds.length ? inArray(schema.node.clusterId, clusterIds) : undefined,
      ),
    );
  const covered = new Set(nodes.map((node) => node.cluster));
  const missing = nodes.filter((node) =>
    BUILTIN_CHALLENGE_FEATURES.some((f) => !nodeSupportsFeature(node.features, f)),
  );
  const available =
    nodes.length > 0 && !missing.length && clusterIds.every((id) => covered.has(id));
  if (required && !available)
    fail("NODE_CAPABILITY_REQUIRED", "Active nodes must support local interactive challenges", {
      features: BUILTIN_CHALLENGE_FEATURES.join(", "),
      nodes: missing
        .slice(0, 5)
        .map((node) => node.name)
        .join(", "),
    });
  return available;
}

export function assertGeoFeatures(tx: Executor, clusterIds: string[], features: string[]) {
  return assertNodeFeatures(
    tx,
    clusterIds,
    [...new Set(features)],
    "active nodes lack the required GeoIP data",
  );
}

/**
 * Refuses with NODE_CAPABILITY_REQUIRED while an active node of the clusters lacks one of
 * `features`, naming the missing features and (the first five of) the nodes that lack them.
 */
export async function assertNodeFeatures(
  tx: Executor,
  clusterIds: string[],
  features: string[],
  message: string,
) {
  if (!features.length || !clusterIds.length) return;
  const nodes = await tx
    .select({ name: schema.node.name, features: schema.node.supportedFeatures })
    .from(schema.node)
    .where(and(inArray(schema.node.clusterId, clusterIds), eq(schema.node.status, "active")))
    .orderBy(asc(schema.node.name));
  const missing = features.filter((feature) =>
    nodes.some((node) => !nodeSupportsFeature(node.features, feature)),
  );
  if (!missing.length) return;
  const lacking = nodes
    .filter((node) => missing.some((feature) => !nodeSupportsFeature(node.features, feature)))
    .map((node) => node.name);
  const shown = lacking.slice(0, 5).join(", ");
  fail("NODE_CAPABILITY_REQUIRED", message, {
    features: missing.join(", "),
    nodes: lacking.length > 5 ? `${shown} +${lacking.length - 5}` : shown,
  });
}

export async function assertStreamSupport(tx: Executor, clusterId: string) {
  const [active] = await tx
    .select({ id: schema.node.id })
    .from(schema.node)
    .where(and(eq(schema.node.clusterId, clusterId), eq(schema.node.status, "active")))
    .limit(1);
  if (!active)
    fail("NODE_CAPABILITY_REQUIRED", "No active streaming nodes", {
      features: STREAM_POLICIES_FEATURE,
      nodes: "",
    });
  await assertNodeFeatures(
    tx,
    [clusterId],
    [STREAM_POLICIES_FEATURE],
    "Active nodes lack streaming support",
  );
}
