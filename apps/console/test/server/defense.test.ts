import { defenseSettings } from "@edgeweir/contract";
import { schema } from "@edgeweir/db";
import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/server/app";
import { defenseSnapshot, reportDefense } from "../../src/server/services/defense";
import { evaluateDefense } from "../../src/server/services/defense-window";
import { createTestContext, rpcClient, rpcError, setupPlatform, signIn } from "./helpers";

const settings = defenseSettings.parse({
  dimension: "ip",
  action: "ban",
  threshold: 100,
  windowSeconds: 10,
});
const samples = (counts: number[]) =>
  counts.flatMap((n, i) =>
    [0, 5].map((start) => ({
      start,
      nodeId: String(i),
      boot: "stable",
      counts: { "198.51.100.9": start ? n : 0 },
      fault: "",
      missing: 0,
    })),
  );
describe("exact defense windows", () => {
  it.each([
    [[40, 35, 30], "threshold"],
    [[40, 35, 24], "below"],
    [[40, 35, 25], "threshold"],
    [[105, 0, 0], "contributors"],
    [[50, 55], "threshold"],
    [[50, 49], "incomplete"],
    [[110], "incomplete"],
  ] as const)("counts %j", (values, reason) => {
    const rows = samples([...values]);
    expect(evaluateDefense(settings, rows, 3, 10)[0]?.reason).toBe(reason);
  });
  it("does not drop a low frequency key or combine evidence across restarts", () => {
    const rows = samples([40, 35, 30]);
    for (const r of rows)
      Object.assign(
        r.counts,
        Object.fromEntries(Array.from({ length: 300 }, (_, n) => [r.nodeId + "-" + n, 110])),
      );
    expect(evaluateDefense(settings, rows, 3, 10)).toMatchObject([
      { value: "198.51.100.9", contributions: [40, 35, 30] },
    ]);
    for (const fault of ["overflow", "clock", "revision", "truncated"]) {
      expect(
        evaluateDefense(
          settings,
          rows.map((r, i) => (i ? r : { ...r, fault })),
          3,
          10,
        )[0]?.reason,
      ).toBe(fault);
    }
    expect(
      evaluateDefense(
        settings,
        rows.map((r, i) => (i ? r : { ...r, boot: "new" })),
        3,
        10,
      )[0]?.reason,
    ).toBe("restart");
    expect(evaluateDefense({ ...settings, consecutive: 2 }, rows, 3, 10)[0]?.reason).toBe(
      "consecutive",
    );
  });
  it("requires full slots, coverage and non-overlapping evidence", () => {
    const rows = samples([55, 50, 2]);
    const partial = rows.slice(0, 5);
    expect(evaluateDefense(settings, partial, 3, 10)[0]).toMatchObject({
      reason: "threshold",
      contributions: [55, 50],
    });
    expect(evaluateDefense({ ...settings, coverage: 75 }, partial, 3, 10)[0]?.reason).toBe(
      "incomplete",
    );
    const previous = rows.map((r) => ({ ...r, start: r.start - 10 }));
    expect(
      evaluateDefense({ ...settings, consecutive: 2 }, [...previous, ...rows], 3, 10)[0]?.reason,
    ).toBe("threshold");
  });
  it("restricts methods and never bans a range", () => {
    expect(defenseSettings.safeParse({ ...settings, dimension: "subnet" }).success).toBe(false);
    expect(
      defenseSettings.safeParse({ ...settings, action: "challenge", methods: ["POST"] }).success,
    ).toBe(false);
  });
});

describe("defense channel", async () => {
  const { ctx, client } = await createTestContext();
  afterAll(() => client.close());
  it("deduplicates a retry and isolates a manual ban during competing withdrawals", async () => {
    await setupPlatform(ctx);
    const app = createApp(ctx),
      origin = ctx.env.EDGEWEIR_PUBLIC_URL;
    const admin = rpcClient(app, origin, await signIn(app, origin, "admin@example.com"));
    const clusterId = (await admin.clusters.list())[0]?.id ?? "";
    const { site } = await admin.sites.create({
      name: "defense",
      domains: ["defense.test"],
      origins: [{ address: "origin.test" }],
    });
    const nodes = await ctx.db
      .insert(schema.node)
      .values(
        [0, 1, 2].map((n) => ({ clusterId, name: "edge-" + n, supportedFeatures: ["defense-v1"] })),
      )
      .returning();
    await ctx.db.insert(schema.nodeConfigStatus).values(
      nodes.map((n) => ({
        nodeId: n.id,
        state: "applied",
        appliedRevision: 1,
        revisionReceiptVerified: true,
      })),
    );
    const id = site.id;
    const first = nodes[0];
    if (!first) throw new Error("missing node");
    await ctx.db
      .update(schema.node)
      .set({ supportedFeatures: [] })
      .where(eq(schema.node.id, first.id));
    expect(
      (await rpcError(admin.defense.update({ id, settings, expectedRevision: null }))).code,
    ).toBe("DEFENSE_CONFLICT");
    await ctx.db
      .update(schema.node)
      .set({ supportedFeatures: ["defense-v1"] })
      .where(eq(schema.node.id, first.id));
    const state = await admin.defense.update({ id, settings, expectedRevision: null });
    const [p] = await ctx.db
      .select()
      .from(schema.defensePolicy)
      .where(eq(schema.defensePolicy.siteId, id));
    if (!p || !nodes[0] || !state.revision) throw new Error("no policy");
    const ip = "198.51.100.9";
    const manual = await admin.bans.create({
      scope: "site",
      siteId: id,
      cidr: ip,
      reason: "attack",
      durationSeconds: 600,
    });
    for (const [i, node] of nodes.entries()) {
      for (const offset of [0, 5]) {
        const r: Parameters<typeof reportDefense>[2] = {
          siteId: id,
          revision: p.revision,
          epoch: p.epoch,
          configRevision: 1n,
          bootId: "boot",
          startUnix: BigInt(p.since + offset),
          sentUnix: BigInt(p.since + offset + 5),
          sequence: BigInt(1 + offset),
          shard: 0,
          complete: true,
          overflow: false,
          missing: 0,
          counts: offset ? { [ip]: [40, 35, 30][i] ?? 0 } : {},
        };
        await reportDefense(ctx.db, node, r, Number(r.sentUnix));
        if (i === 1) await reportDefense(ctx.db, node, r, Number(r.sentUnix));
      }
    }
    await defenseSnapshot(ctx.db, nodes[0], [], p.since + 15);
    await defenseSnapshot(ctx.db, nodes[0], [], p.since + 15);
    expect((await admin.defense.get({ id })).events).toHaveLength(1);
    const event = (await admin.defense.get({ id })).events[0];
    expect(event).toMatchObject({ count: 105, decision: "ban", receivedNodes: 3 });
    if (!event) throw new Error("no event");
    expect((await rpcError(admin.bans.delete({ id: event.id }))).code).toBe("BAN_NOT_FOUND");
    const [paused] = await Promise.allSettled([
      admin.defense.pause({ id, expectedRevision: p.revision, paused: true }),
      admin.defense.revoke({ id, eventId: event.id, owner: "defense" }),
    ]);
    expect(paused.status).toBe("fulfilled");
    expect((await admin.defense.get({ id })).events[0]?.revoked).toBe(true);
    expect((await admin.bans.list({ siteId: id })).items.map((x) => x.id)).toEqual([manual.id]);
  });
});
