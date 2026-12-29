import { createHash, randomBytes } from "node:crypto";
import {
  type NetworkPolicy,
  SERVICE_ACCOUNT_KEY_PREFIX,
  type ServiceAccount,
  type ServiceAccountKey,
  type ServiceAccountScope,
  serviceAccountScope,
} from "@edgeweir/contract";
import { type Database, schema } from "@edgeweir/db";
import { and, asc, eq, inArray, isNull, lt, or } from "drizzle-orm";
import { fail } from "../lib/errors";
import { type Actor, recordAudit } from "./audit";
import {
  type CreateKeyPolicy,
  lookupHashes,
  policyFields,
  policyJoin,
  policySummary,
  savePolicy,
  servicePolicyJoin,
  sourceAllowed,
} from "./key-network-policy";
import { type Executor, publisher } from "./revisions";

type AccountRow = typeof schema.serviceAccount.$inferSelect;
type PolicyRow = typeof schema.keyNetworkPolicy.$inferSelect;
type KeyRow = typeof schema.serviceAccountKey.$inferSelect;

/** The authenticated service account of a request. */
export interface ServicePrincipal {
  id: string;
  name: string;
  scopes: ServiceAccountScope[];
  keyId: string;
}

/** last_used_at is written at most this often per key. */
const LAST_USED_RESOLUTION_MS = 60_000;

export const hashServiceAccountKey = (key: string) =>
  createHash("sha256").update(key).digest("hex");

export const isServiceAccountKey = (key: string) => key.startsWith(SERVICE_ACCOUNT_KEY_PREFIX);

function keyDto(row: KeyRow, policy: PolicyRow | null, showRules: boolean): ServiceAccountKey {
  return {
    ...policyFields(policy, row.keyHash, showRules),
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    createdAt: row.createdAt.toISOString(),
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
    revokedAt: row.revokedAt?.toISOString() ?? null,
  };
}

const readScopes = (values: string[]): ServiceAccountScope[] =>
  values.flatMap((v) => {
    const parsed = serviceAccountScope.safeParse(v);
    return parsed.success ? [parsed.data] : [];
  });

async function toDtos(
  db: Executor,
  rows: AccountRow[],
  showRules: boolean,
): Promise<ServiceAccount[]> {
  if (!rows.length) return [];
  const keys = await db
    .select({ key: schema.serviceAccountKey, policy: schema.keyNetworkPolicy })
    .from(schema.serviceAccountKey)
    .leftJoin(schema.keyNetworkPolicy, servicePolicyJoin)
    .where(
      inArray(
        schema.serviceAccountKey.serviceAccountId,
        rows.map((r) => r.id),
      ),
    )
    .orderBy(asc(schema.serviceAccountKey.createdAt));
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    scopes: readScopes(r.scopes),
    enabled: r.enabled,
    keys: keys
      .filter(({ key }) => key.serviceAccountId === r.id)
      .map(({ key, policy }) => keyDto(key, policy, showRules)),
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  }));
}

async function findAccount(db: Executor, id: string) {
  const [row] = await db
    .select()
    .from(schema.serviceAccount)
    .where(eq(schema.serviceAccount.id, id));
  if (!row) fail("SERVICE_ACCOUNT_NOT_FOUND", "service account not found");
  return row;
}

async function assertNameFree(db: Executor, name: string, exceptId?: string) {
  const [taken] = await db
    .select({ id: schema.serviceAccount.id })
    .from(schema.serviceAccount)
    .where(eq(schema.serviceAccount.name, name));
  if (taken && taken.id !== exceptId)
    fail("SERVICE_ACCOUNT_NAME_TAKEN", `service account name already exists: ${name}`, { name });
}

async function one(db: Executor, id: string, actor: Actor) {
  const [dto] = await toDtos(db, [await findAccount(db, id)], actor.type === "user");
  if (!dto) throw new Error("service account not readable");
  return dto;
}

export async function listServiceAccounts(db: Database, showRules: boolean) {
  return toDtos(
    db,
    await db.select().from(schema.serviceAccount).orderBy(asc(schema.serviceAccount.name)),
    showRules,
  );
}

export async function createServiceAccount(
  db: Database,
  input: { name: string; scopes: ServiceAccountScope[]; enabled: boolean },
  actor: Actor,
) {
  return db.transaction(async (tx) => {
    await assertNameFree(tx, input.name);
    const [row] = await tx
      .insert(schema.serviceAccount)
      .values({
        name: input.name,
        scopes: input.scopes,
        enabled: input.enabled,
        createdByUserId: publisher(actor),
      })
      .returning();
    if (!row) throw new Error("service account insert failed");
    await recordAudit(tx, actor, {
      action: "service_account.create",
      targetType: "service_account",
      targetId: row.id,
      targetName: row.name,
      metadata: { scopes: input.scopes, enabled: input.enabled },
    });
    return one(tx, row.id, actor);
  });
}

export async function updateServiceAccount(
  db: Database,
  input: { id: string; name?: string; scopes?: ServiceAccountScope[]; enabled?: boolean },
  actor: Actor,
) {
  return db.transaction(async (tx) => {
    const before = await findAccount(tx, input.id);
    if (input.name !== undefined) await assertNameFree(tx, input.name, before.id);
    const [row] = await tx
      .update(schema.serviceAccount)
      .set({
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.scopes !== undefined ? { scopes: input.scopes } : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        updatedAt: new Date(),
      })
      .where(eq(schema.serviceAccount.id, before.id))
      .returning();
    if (!row) throw new Error("service account disappeared");
    await recordAudit(tx, actor, {
      action: "service_account.update",
      targetType: "service_account",
      targetId: row.id,
      targetName: row.name,
      metadata: {
        from: { name: before.name, scopes: before.scopes, enabled: before.enabled },
        to: { name: row.name, scopes: row.scopes, enabled: row.enabled },
      },
    });
    return one(tx, row.id, actor);
  });
}

export async function deleteServiceAccount(db: Database, id: string, actor: Actor) {
  return db.transaction(async (tx) => {
    const row = await findAccount(tx, id);
    const keys = await tx
      .select({ id: schema.serviceAccountKey.id })
      .from(schema.serviceAccountKey)
      .where(eq(schema.serviceAccountKey.serviceAccountId, id))
      .for("update");
    if (keys.length)
      await tx.delete(schema.keyNetworkPolicy).where(
        and(
          eq(schema.keyNetworkPolicy.kind, "service"),
          inArray(
            schema.keyNetworkPolicy.keyId,
            keys.map((k) => k.id),
          ),
        ),
      );
    await tx.delete(schema.serviceAccount).where(eq(schema.serviceAccount.id, id));
    await recordAudit(tx, actor, {
      action: "service_account.delete",
      targetType: "service_account",
      targetId: id,
      targetName: row.name,
    });
    return { ok: true as const };
  });
}

async function lockedKey(tx: Executor, id: string, keyId: string) {
  const [key] = await tx
    .select()
    .from(schema.serviceAccountKey)
    .where(
      and(
        eq(schema.serviceAccountKey.serviceAccountId, id),
        eq(schema.serviceAccountKey.id, keyId),
      ),
    )
    .for("update");
  if (!key) fail("SERVICE_ACCOUNT_KEY_NOT_FOUND", "service account key not found");
  const [policy] = await tx
    .select()
    .from(schema.keyNetworkPolicy)
    .where(policyJoin("service", key.id));
  return { key, policy: policy ?? null };
}

/** Creates a key; the secret is returned once and only its SHA-256 is stored. */
export async function createServiceAccountKey(
  db: Database,
  input: CreateKeyPolicy & { id: string; name: string },
  actor: Actor,
) {
  if (actor.type !== "user" && (input.networkPolicy || input.inheritFromKeyId))
    fail("ACCESS_KEY_SESSION_REQUIRED", "sign in to set a key policy");
  const secret = `${SERVICE_ACCOUNT_KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
  return db.transaction(async (tx) => {
    const account = await findAccount(tx, input.id);
    let policy = input.networkPolicy;
    if (input.inheritFromKeyId) {
      const source = await lockedKey(tx, account.id, input.inheritFromKeyId);
      policy = policyFields(source.policy, source.key.keyHash).networkPolicy;
    }
    const [row] = await tx
      .insert(schema.serviceAccountKey)
      .values({
        serviceAccountId: account.id,
        name: input.name,
        keyHash: hashServiceAccountKey(secret),
        prefix: secret.slice(0, 12),
      })
      .returning();
    if (!row) throw new Error("service account key insert failed");
    const saved = policy
      ? await savePolicy(tx, "service", row.id, row.keyHash, null, policy, 0)
      : null;
    await recordAudit(tx, actor, {
      action: "service_account.key_create",
      targetType: "service_account",
      targetId: account.id,
      targetName: account.name,
      metadata: {
        keyId: row.id,
        name: input.name,
        prefix: row.prefix,
        ...(saved
          ? { policy: policySummary(saved.row), inheritFromKeyId: input.inheritFromKeyId }
          : {}),
      },
    });
    return {
      key: keyDto(
        { ...row, keyHash: saved?.hash ?? row.keyHash },
        saved?.row ?? null,
        actor.type === "user",
      ),
      secret,
    };
  });
}

export async function updateServiceAccountKey(
  db: Database,
  input: { id: string; keyId: string; policyRevision: number; networkPolicy: NetworkPolicy },
  actor: Actor,
) {
  if (actor.type !== "user") fail("ACCESS_KEY_SESSION_REQUIRED", "sign in to edit key policies");
  return db.transaction(async (tx) => {
    const account = await findAccount(tx, input.id);
    const { key, policy } = await lockedKey(tx, account.id, input.keyId);
    if (key.revokedAt) fail("ACCESS_KEY_REVOKED", "key revoked");
    const saved = await savePolicy(
      tx,
      "service",
      key.id,
      key.keyHash,
      policy,
      input.networkPolicy,
      input.policyRevision,
    );
    await recordAudit(tx, actor, {
      action: "service_account.key_update",
      targetType: "service_account",
      targetId: account.id,
      targetName: account.name,
      metadata: { keyId: key.id, from: policySummary(policy), to: policySummary(saved.row) },
    });
    return keyDto({ ...key, keyHash: saved.hash }, saved.row, true);
  });
}

export async function revokeServiceAccountKey(
  db: Database,
  input: { id: string; keyId: string },
  actor: Actor,
) {
  return db.transaction(async (tx) => {
    const account = await findAccount(tx, input.id);
    const { key: existing, policy } = await lockedKey(tx, account.id, input.keyId);
    if (existing.revokedAt) return keyDto(existing, policy, actor.type === "user");
    const [row] = await tx
      .update(schema.serviceAccountKey)
      .set({ revokedAt: new Date() })
      .where(eq(schema.serviceAccountKey.id, existing.id))
      .returning();
    if (!row) throw new Error("service account key disappeared");
    await recordAudit(tx, actor, {
      action: "service_account.key_revoke",
      targetType: "service_account",
      targetId: account.id,
      targetName: account.name,
      metadata: { keyId: row.id, prefix: row.prefix },
    });
    return keyDto(row, policy, actor.type === "user");
  });
}

export async function findServiceAccountKey(db: Database, key: string, ip: string) {
  if (!isServiceAccountKey(key) || key.length > 200) return null;
  const [row] = await db
    .select({
      key: schema.serviceAccountKey,
      account: schema.serviceAccount,
      policy: schema.keyNetworkPolicy,
    })
    .from(schema.serviceAccountKey)
    .innerJoin(
      schema.serviceAccount,
      eq(schema.serviceAccount.id, schema.serviceAccountKey.serviceAccountId),
    )
    .leftJoin(schema.keyNetworkPolicy, servicePolicyJoin)
    .where(inArray(schema.serviceAccountKey.keyHash, lookupHashes(hashServiceAccountKey(key))));
  if (!row || row.key.revokedAt || !row.account.enabled) return null;
  if (!(await sourceAllowed(db, row.policy, row.key.keyHash, ip))) return null;
  return row;
}

export async function authenticateServiceAccountKey(
  db: Database,
  key: string,
  ip: string,
): Promise<ServicePrincipal | null> {
  const row = await findServiceAccountKey(db, key, ip);
  if (!row) return null;
  const now = new Date();
  await db
    .update(schema.serviceAccountKey)
    .set({ lastUsedAt: now })
    .where(
      and(
        eq(schema.serviceAccountKey.id, row.key.id),
        or(
          isNull(schema.serviceAccountKey.lastUsedAt),
          lt(
            schema.serviceAccountKey.lastUsedAt,
            new Date(now.getTime() - LAST_USED_RESOLUTION_MS),
          ),
        ),
      ),
    );
  return {
    id: row.account.id,
    name: row.account.name,
    scopes: readScopes(row.account.scopes),
    keyId: row.key.id,
  };
}
