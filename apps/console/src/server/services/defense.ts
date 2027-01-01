import { createHash, randomUUID } from "node:crypto";
import { isIP } from "node:net";
import {
  type DefenseChange,
  type DefenseState,
  defenseSettings,
  parseBanCidr,
  protectedBanRanges,
} from "@edgeweir/contract";
import { type Database, schema } from "@edgeweir/db";
import type { ReportDefenseRequest } from "@edgeweir/proto";
import { and, desc, eq, gt, gte, isNull, lt, sql } from "drizzle-orm";
import { fail } from "../lib/errors";
import { lockBans, lockClusterPublish } from "../lib/locks";
import { type Actor, recordAudit } from "./audit";
import { nextSeq, notifyBans, protectedAddresses } from "./bans";
import { evaluateDefense } from "./defense-window";
import { type Executor, publishRevision, type Tx } from "./revisions";
import { findSite } from "./sites";

const {
  defensePolicy: P,
  defenseBucket: B,
  defenseEvent: E,
  node: N,
  nodeConfigStatus: C,
  ipBan: I,
} = schema;
type Policy = typeof P.$inferSelect;
type Peer = { id: string; clusterId: string };
const seconds = () => Math.floor(Date.now() / 1000);
const boundary = (now: number) => now - (now % 5);
const conflict = (): never =>
  fail("DEFENSE_CONFLICT", "defense revision, domain or node capability changed");
const cap = 32;

// A rollout resets the counting window. Only a change of members or support
// invalidates active decisions. The node expects a 64-character epoch.
const epochPart = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32);

async function membership(db: Executor, clusterId: string) {
  const nodes = await db
    .select({
      id: N.id,
      features: N.supportedFeatures,
      revision: C.appliedRevision,
      verified: C.revisionReceiptVerified,
      state: C.state,
      skew: N.clockOffsetMs,
    })
    .from(N)
    .leftJoin(C, eq(C.nodeId, N.id))
    .where(
      and(eq(N.clusterId, clusterId), eq(N.status, "active"), isNull(N.decommissionRequestedAt)),
    )
    .orderBy(N.id);
  const revision = nodes[0]?.revision ?? 0;
  const supported = nodes.length >= 2 && nodes.every((n) => n.features.includes("defense-v1"));
  const ready =
    supported &&
    revision > 0 &&
    nodes.every((n) => n.verified && n.state === "applied" && n.revision === revision);
  const members = epochPart([clusterId, supported, nodes.map((n) => n.id)]);
  const epoch = members + epochPart([revision, ready]);
  return { nodes, ready, supported, revision, members, epoch };
}
type Members = Awaited<ReturnType<typeof membership>>;

export async function getDefense(db: Executor, id: string): Promise<DefenseState> {
  const site = await findSite(db, id);
  const m = await membership(db, site.clusterId);
  const [p] = await db
    .select()
    .from(P)
    .where(and(eq(P.siteId, id), eq(P.clusterId, site.clusterId)));
  const rows = await db
    .select()
    .from(E)
    .where(and(eq(E.siteId, id), eq(E.clusterId, site.clusterId)))
    .orderBy(desc(sql`${E.expires} > ${seconds()} and not ${E.revoked}`), desc(E.end))
    .limit(64);
  return {
    supported: m.supported,
    expectedNodes: m.nodes.length,
    revision: p?.revision ?? null,
    settings: p ? defenseSettings.parse(p.settings) : null,
    paused: p?.paused ?? true,
    events: rows.map((e) => ({
      id: e.id,
      owner: "defense",
      revision: e.revision,
      end: e.end,
      dimension: e.dimension,
      value: e.value,
      reason: e.reason,
      decision: e.decision as DefenseState["events"][number]["decision"],
      count: e.contributions.reduce((a, b) => a + b, 0),
      contributors: e.contributions.filter((n) => n > 0).length,
      contributions: e.contributions,
      expectedNodes: e.expected,
      receivedNodes: e.contributions.length,
      complete:
        e.expected === e.contributions.length &&
        ["threshold", "below", "contributors", "consecutive", "protected", "capacity"].includes(
          e.reason,
        ),
      missing: e.missing,
      threshold: e.threshold,
      expires: e.expires,
      cooldown: e.cooldown,
      revoked: e.revoked,
      appliedNodes: e.applied.length,
    })),
  };
}

async function withdraw(tx: Tx, p: Policy, now: number, id?: string) {
  const settings = defenseSettings.parse(p.settings);
  const rows = await tx
    .update(E)
    .set({ revoked: true, cooldown: now + settings.cooldownSeconds, applied: [] })
    .where(
      and(
        eq(E.siteId, p.siteId),
        eq(E.clusterId, p.clusterId),
        eq(E.revision, p.revision),
        eq(E.revoked, false),
        gt(E.expires, now),
        id ? eq(E.id, id) : undefined,
      ),
    )
    .returning();
  if (id && !rows.length) conflict();
  for (const e of rows) {
    if (e.decision !== "ban") continue;
    await lockBans(tx, "exclusive");
    await tx
      .update(I)
      .set({ removedAt: new Date(now * 1000), seq: await nextSeq(tx) })
      .where(and(eq(I.id, e.id), eq(I.source, "defense"), eq(I.siteId, p.siteId)));
    await notifyBans(tx, [p.clusterId]);
  }
}

export async function changeDefense(db: Database, input: DefenseChange, actor: Actor) {
  return db.transaction(async (tx) => {
    const site = await findSite(tx, input.id, true);
    await lockClusterPublish(tx, site.clusterId);
    const [p] = await tx.select().from(P).where(eq(P.siteId, site.id)).for("update");
    const now = seconds();
    if ("eventId" in input) {
      if (!p || p.clusterId !== site.clusterId || input.owner !== "defense") return conflict();
      await withdraw(tx, p, now, input.eventId);
    } else {
      if (input.expectedRevision !== (p?.clusterId === site.clusterId ? p.revision : null))
        conflict();
      const settings = defenseSettings.parse("settings" in input ? input.settings : p?.settings);
      const paused = "paused" in input && input.paused;
      const m = await membership(tx, site.clusterId);
      if (!paused) {
        if (
          !site.enabled ||
          (settings.action !== "observe" && (!m.supported || m.nodes.length < settings.minNodes))
        )
          conflict();
        if (settings.host) {
          const D = schema.siteDomain;
          const [domain] = await tx
            .select()
            .from(D)
            .where(and(eq(D.siteId, site.id), eq(D.kind, "exact"), eq(D.name, settings.host)));
          if (!domain) conflict();
        }
      }
      if (p) await withdraw(tx, p, now);
      const values = {
        siteId: site.id,
        clusterId: site.clusterId,
        settings,
        paused,
        revision: randomUUID(),
        closed: boundary(now),
        since: boundary(now) + 5,
        epoch: m.epoch,
      };
      await tx.insert(P).values(values).onConflictDoUpdate({ target: P.siteId, set: values });
      if (settings.action === "challenge" && !paused)
        await publishRevision(tx, {
          clusterId: site.clusterId,
          actor,
          reason: { code: "site_protection_updated", params: { site: site.name } },
        });
    }
    await recordAudit(tx, actor, {
      action: "site.defense_change",
      targetType: "site",
      targetId: site.id,
      targetName: site.name,
      metadata: { ...input },
    });
    return getDefense(tx, site.id);
  });
}

type Report = Omit<ReportDefenseRequest, "$typeName" | "$unknown">;
export async function reportDefense(db: Database, node: Peer, r: Report, now = seconds()) {
  if (
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(r.siteId) ||
    !r.bootId ||
    r.bootId.length > 64 ||
    r.sequence <= 0n ||
    r.sequence > 9223372036854775807n
  )
    return;
  await db.transaction(async (tx) => {
    const [p] = await tx
      .select()
      .from(P)
      .where(and(eq(P.siteId, r.siteId), eq(P.clusterId, node.clusterId), eq(P.paused, false)))
      .for("update");
    if (!p) return;
    const m = await membership(tx, node.clusterId);
    const member = m.nodes.find((n) => n.id === node.id);
    if (!member) return;
    let start = Number(r.startUnix);
    const clock =
      Math.abs(member.skew ?? 0) > 2000 ||
      Math.abs(Number(r.sentUnix) - now) > 2 ||
      start > now - 5 ||
      start % 5 !== 0;
    if (clock) start = boundary(now) - 5;
    if (start < p.closed || start < p.since || start < boundary(now) - 5) return;
    const entries = Object.entries(r.counts);
    const invalid =
      entries.length > 4096 ||
      entries.some(
        ([k, n]) => !k || Buffer.byteLength(k) > 256 || k.includes("\0") || n <= 0 || n > 100000000,
      );
    const [latest] = await tx
      .select({ start: B.start, sequence: B.sequence })
      .from(B)
      .where(
        and(
          eq(B.siteId, p.siteId),
          eq(B.revision, p.revision),
          eq(B.nodeId, node.id),
          eq(B.boot, r.bootId),
        ),
      )
      .orderBy(desc(B.start))
      .limit(1);
    const unordered =
      latest && (latest.start > start || (latest.start < start && latest.sequence >= r.sequence));
    const fault = clock
      ? "clock"
      : unordered
        ? "sequence"
        : r.revision !== p.revision ||
            r.epoch !== p.epoch ||
            m.epoch !== p.epoch ||
            r.configRevision !== BigInt(m.revision)
          ? "revision"
          : r.overflow
            ? "overflow"
            : !r.complete || r.shard !== 0 || invalid
              ? "truncated"
              : "";
    const inserted = await tx
      .insert(B)
      .values({
        siteId: p.siteId,
        revision: p.revision,
        nodeId: node.id,
        boot: r.bootId,
        sequence: r.sequence,
        shard: Math.min(r.shard, 2147483647),
        start,
        fault,
        counts: fault ? {} : r.counts,
        missing: Math.min(r.missing, 2147483647),
      })
      .onConflictDoNothing()
      .returning({ id: B.id });
    if (!inserted.length) {
      const [old] = await tx
        .select()
        .from(B)
        .where(
          and(
            eq(B.siteId, p.siteId),
            eq(B.revision, p.revision),
            eq(B.start, start),
            eq(B.nodeId, node.id),
          ),
        );
      if (old && (old.boot !== r.bootId || old.sequence !== r.sequence || old.shard !== r.shard))
        await tx.update(B).set({ fault: "restart" }).where(eq(B.id, old.id));
    }
  });
}

async function settle(tx: Tx, p: Policy, m: Members, end: number, now: number) {
  const s = defenseSettings.parse(p.settings);
  const start = end - s.windowSeconds * s.consecutive;
  if (start < p.since) return;
  const samples = await tx
    .select()
    .from(B)
    .where(
      and(
        eq(B.siteId, p.siteId),
        eq(B.revision, p.revision),
        gte(B.start, start),
        lt(B.start, end),
      ),
    );
  const results = evaluateDefense(s, samples, m.nodes.length, end);
  const holds = await tx
    .select()
    .from(E)
    .where(and(eq(E.siteId, p.siteId), eq(E.clusterId, p.clusterId), gt(E.cooldown, now)));
  let slots = cap - holds.filter((e) => e.expires > now && !e.revoked).length;
  const protectedRange =
    s.action === "ban" ? protectedBanRanges(await protectedAddresses(tx, p.clusterId)) : null;
  let emitted = 0;
  for (const result of results) {
    if (holds.some((e) => e.dimension === s.dimension && e.value === result.value)) continue;
    const id = randomUUID();
    let reason = m.ready ? result.reason : "revision";
    if (reason === "threshold" && slots <= 0) reason = "capacity";
    const target = parseBanCidr(result.value);
    if (
      reason === "threshold" &&
      protectedRange &&
      (!isIP(result.value) || !target.ok || protectedRange(target.cidr))
    )
      reason = "protected";
    const decision = reason === "threshold" ? s.action : "observe";
    const expires = decision === "observe" ? 0 : now + s.ttlSeconds;
    const cooldown = expires ? expires + s.cooldownSeconds : 0;
    await tx.insert(E).values({
      ...result,
      id,
      siteId: p.siteId,
      clusterId: p.clusterId,
      revision: p.revision,
      end,
      dimension: s.dimension,
      expected: m.nodes.length,
      threshold: s.threshold,
      reason,
      decision,
      expires,
      cooldown,
    });
    if (decision === "ban" && target.ok) {
      await lockBans(tx, "exclusive");
      await tx.insert(I).values({
        id,
        siteId: p.siteId,
        clusterId: p.clusterId,
        cidr: target.text,
        scope: "site",
        source: "defense",
        reason: "attack",
        expiresAt: new Date(expires * 1000),
        seq: await nextSeq(tx),
        trigger: {
          metric: "requests",
          threshold: s.threshold,
          observed: result.contributions.reduce((a, b) => a + b, 0),
          windowSeconds: s.windowSeconds,
        },
      });
      await notifyBans(tx, [p.clusterId]);
    }
    if (expires) slots--;
    if (++emitted >= cap) break;
  }
}

export async function defenseSnapshot(
  db: Database,
  node: Peer,
  applied: string[],
  now = seconds(),
) {
  return db.transaction(async (tx) => {
    const rules = [],
      actions = [];
    const policies = await tx
      .select({ p: P, enabled: schema.site.enabled, cluster: schema.site.clusterId })
      .from(P)
      .innerJoin(schema.site, eq(schema.site.id, P.siteId))
      .where(and(eq(P.clusterId, node.clusterId), eq(P.paused, false)))
      .orderBy(P.siteId)
      .for("update", { of: P });
    const m = await membership(tx, node.clusterId);
    const end = boundary(now) - 5;
    for (const { p, enabled, cluster } of policies) {
      const s = defenseSettings.parse(p.settings);
      if (!enabled || cluster !== node.clusterId) {
        await withdraw(tx, p, now);
        await tx.update(P).set({ paused: true }).where(eq(P.siteId, p.siteId));
        continue;
      }
      if (!p.epoch.startsWith(m.members)) {
        await withdraw(tx, p, now);
        await tx
          .insert(E)
          .values({
            siteId: p.siteId,
            clusterId: p.clusterId,
            revision: p.revision,
            end,
            dimension: s.dimension,
            value: "",
            reason: "membership",
            decision: "observe",
            expected: m.nodes.length,
            contributions: [],
            threshold: s.threshold,
            missing: 0,
            expires: 0,
            cooldown: 0,
          })
          .onConflictDoNothing();
      }
      if (p.epoch !== m.epoch) {
        await tx
          .update(P)
          .set({ epoch: m.epoch, since: boundary(now) + 5, closed: end })
          .where(eq(P.siteId, p.siteId));
      } else if (p.closed < end) {
        await settle(tx, p, m, end, now);
        await tx.update(P).set({ closed: end }).where(eq(P.siteId, p.siteId));
      }
      const member = m.nodes.find((n) => n.id === node.id);
      if (!member) continue;
      rules.push({
        siteId: p.siteId,
        revision: p.revision,
        epoch: m.epoch,
        dimension: s.dimension,
        host: s.host,
        path: s.path,
        prefix: s.prefix,
        methods: s.methods,
        configRevision: BigInt(member.revision ?? 0),
      });
      const live = await tx
        .select()
        .from(E)
        .where(
          and(
            eq(E.siteId, p.siteId),
            eq(E.revision, p.revision),
            gt(E.expires, now),
            eq(E.revoked, false),
          ),
        );
      for (const e of live) {
        if (applied.includes(e.id) !== e.applied.includes(node.id)) {
          const ids = e.applied.filter((id) => id !== node.id);
          if (applied.includes(e.id)) ids.push(node.id);
          await tx.update(E).set({ applied: ids }).where(eq(E.id, e.id));
        }
        if (e.decision === "challenge")
          actions.push({
            id: e.id,
            siteId: e.siteId,
            revision: e.revision,
            value: e.value,
            expiresUnix: BigInt(e.expires),
            owner: "defense",
          });
      }
    }
    const gen = await tx.execute<{ gen: string }>(
      sql`select floor(extract(epoch from clock_timestamp())*1000000)::text as gen`,
    );
    return { rules, actions, generation: BigInt(gen.rows[0]?.gen ?? "0"), serverUnix: BigInt(now) };
  });
}
