import { loginAllowListContains, type NetworkPolicy, networkPolicy } from "@edgeweir/contract";
import { schema } from "@edgeweir/db";
import { and, eq, isNull, lt, or, type SQL, sql } from "drizzle-orm";
import { fail } from "../lib/errors";
import { recordAudit } from "./audit";
import type { Executor } from "./revisions";

const policies = schema.keyNetworkPolicy;
type PolicyRow = typeof policies.$inferSelect;
type Kind = PolicyRow["kind"];
export type CreateKeyPolicy = { networkPolicy?: NetworkPolicy; inheritFromKeyId?: string };
const unrestricted: NetworkPolicy = { mode: "unrestricted", cidrs: [] };

// Older readers look up the bare digest, including for idempotent replays.
// Tag restricted digests in the same transaction so they cannot match on a downgrade.
const marker = "ip1:";
export function lookupHashes(hash: string) {
  return [hash, marker + hash];
}
export function policyJoin(kind: Kind, id: SQL | string) {
  return and(eq(policies.kind, kind), eq(policies.keyId, id));
}
export const accessPolicyJoin = policyJoin("access", sql`${schema.apikey.id}`);
export const servicePolicyJoin = policyJoin("service", sql`${schema.serviceAccountKey.id}::text`);

function checkedPolicy(row: PolicyRow | null, hash: string) {
  const value = row ? networkPolicy.parse({ mode: row.mode, cidrs: row.cidrs }) : unrestricted;
  if ((value.mode === "allow") !== hash.startsWith(marker))
    throw new Error("Inconsistent key network policy");
  return value;
}

export function policyFields(row: PolicyRow | null, hash: string, showRules = true) {
  const policy = checkedPolicy(row, hash);
  const denied = Math.max(row?.lastDeniedAt?.getTime() ?? 0, row?.lastUnknownAt?.getTime() ?? 0);
  return {
    ...(showRules ? { networkPolicy: policy } : {}),
    policyRevision: row?.revision ?? 0,
    networkMode: policy.mode,
    networkCount: policy.cidrs.length,
    lastDeniedAt: denied ? new Date(denied).toISOString() : null,
  };
}

export function policySummary(row: PolicyRow | null) {
  return {
    mode: row?.mode ?? "unrestricted",
    count: row?.cidrs.length ?? 0,
    revision: row?.revision ?? 0,
  };
}

// The caller holds the credential row lock, including for the first revision.
export async function savePolicy(
  tx: Executor,
  kind: Kind,
  keyId: string,
  hash: string,
  previous: PolicyRow | null,
  policy: NetworkPolicy,
  expected: number | undefined,
) {
  if ((previous?.revision ?? 0) !== expected)
    fail("KEY_POLICY_CONFLICT", "key network policy changed");
  const value = networkPolicy.parse(policy);
  const digest = hash.startsWith(marker) ? hash.slice(marker.length) : hash;
  const stored = value.mode === "allow" ? marker + digest : digest;
  if (stored !== hash) {
    if (kind === "access")
      await tx.update(schema.apikey).set({ key: stored }).where(eq(schema.apikey.id, keyId));
    else
      await tx
        .update(schema.serviceAccountKey)
        .set({ keyHash: stored })
        .where(eq(schema.serviceAccountKey.id, keyId));
  }
  const change = { ...value, revision: expected + 1 };
  const [row] = await tx
    .insert(policies)
    .values({ kind, keyId, ...change })
    .onConflictDoUpdate({ target: [policies.kind, policies.keyId], set: change })
    .returning();
  if (!row) throw new Error("key policy missing");
  return { row, hash: stored };
}

export async function sourceAllowed(
  db: Executor,
  policy: PolicyRow | null,
  hash: string,
  ip: string,
) {
  if (!policy) return !hash.startsWith(marker);
  const parsed = networkPolicy.safeParse({ mode: policy.mode, cidrs: policy.cidrs });
  if (!parsed.success || (parsed.data.mode === "allow") !== hash.startsWith(marker)) return false;
  const value = parsed.data;
  if (value.mode === "unrestricted" || loginAllowListContains(value.cidrs, ip)) return true;
  const last = ip ? policy.lastDeniedAt : policy.lastUnknownAt;
  const now = new Date();
  const cutoff = new Date(now.getTime() - 60_000);
  if (!last || last < cutoff) {
    await db.transaction(async (tx) => {
      const column = ip ? policies.lastDeniedAt : policies.lastUnknownAt;
      const [logged] = await tx
        .update(policies)
        .set(ip ? { lastDeniedAt: now } : { lastUnknownAt: now })
        .where(
          and(
            policyJoin(policy.kind, policy.keyId),
            eq(policies.revision, policy.revision),
            or(isNull(column), lt(column, cutoff)),
          ),
        )
        .returning({ id: policies.keyId });
      if (logged)
        await recordAudit(
          tx,
          { type: "system", id: "", ip },
          {
            action: "key.network_denied",
            targetType: policy.kind === "access" ? "api_key" : "service_account",
            targetId: policy.keyId,
            metadata: {
              kind: policy.kind,
              revision: policy.revision,
              reason: ip ? "outside" : "unknown_source",
            },
          },
        );
    });
  }
  return false;
}
