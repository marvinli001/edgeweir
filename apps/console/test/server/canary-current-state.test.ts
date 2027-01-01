import {
  DEVELOPMENT_MODE_FEATURE,
  decodeNodeConfig,
  EXTENSIONS_FEATURE,
  EXTENSIONS_V2_FEATURE,
} from "@edgeweir/config-compiler";
import { tlsSettings } from "@edgeweir/contract";
import { schema } from "@edgeweir/db";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/server/app";
import { systemActor } from "../../src/server/services/audit";
import {
  certificateKeyBinding,
  inspectCertificate,
  nodeCertificates,
} from "../../src/server/services/certificates";
import { expireDevelopmentModes } from "../../src/server/services/development-mode";
import { latestRevision, nodeTarget, publishRevision } from "../../src/server/services/revisions";
import { evaluateRollout } from "../../src/server/services/rollout";
import { PACKAGE, PUBLIC_JWK, SIGNATURE } from "./extension-fixtures";
import { type ApiClient, createTestContext, rpcClient, setupPlatform, signIn } from "./helpers";

type TestNode = { id: string; clusterId: string; nodeGroupId: string | null };

/** What the configuration canary keeps current on every node, whatever the window. */
describe("configuration canary and current state", async () => {
  const { ctx, client: pglite } = await createTestContext();
  const app = createApp(ctx);
  const origin = ctx.env.EDGEWEIR_PUBLIC_URL;
  let admin: ApiClient;
  let clusterId: string;
  let siteId: string;
  let defaultGroup: string;
  let canaryGroup: string;
  let canary: TestNode;
  let stable: TestNode;
  let renames = 0;

  const policy = {
    enabled: true,
    windowSeconds: 300,
    autoPromote: true,
    errorRatioMultiplier: 2,
    errorRatioFloor: 0.05,
    minRequests: 10,
  };
  const rollout = () => admin.clusters.rollout({ id: clusterId });
  const change = async (id = siteId) => {
    renames++;
    return (await admin.sites.update({ id, name: `site-${renames}` })).revision.revision;
  };
  /** The node's target, from its row as the node channel reads it. */
  const target = async (node: TestNode) => {
    const [row] = await ctx.db.select().from(schema.node).where(eq(schema.node.id, node.id));
    if (!row) throw new Error("node missing");
    return nodeTarget(ctx.db, row);
  };
  const config = async (node: TestNode) =>
    decodeNodeConfig((await target(node))?.ir ?? new Uint8Array());
  /** Heartbeat at `at`: the node reports `revision`, applied at `appliedAt`. */
  const report = async (node: TestNode, revision: number, at = new Date(), appliedAt = at) => {
    const [row] = await ctx.db
      .select()
      .from(schema.configRevision)
      .where(
        and(
          eq(schema.configRevision.clusterId, clusterId),
          eq(schema.configRevision.revision, revision),
        ),
      );
    const values = {
      nodeId: node.id,
      appliedRevision: revision,
      appliedContentHash: row?.contentHash ?? "",
      state: "applied",
      dataPlaneHealthy: true,
      appliedAt,
      reportedAt: at,
    };
    await ctx.db
      .insert(schema.nodeConfigStatus)
      .values(values)
      .onConflictDoUpdate({ target: schema.nodeConfigStatus.nodeId, set: values });
    await ctx.db.update(schema.node).set({ lastSeenAt: at }).where(eq(schema.node.id, node.id));
  };
  /** Both nodes report their targets: the start of every scenario. */
  const settle = async () => {
    for (const node of [canary, stable]) await report(node, (await config(node)).revision as never);
  };

  beforeAll(async () => {
    await setupPlatform(ctx);
    admin = rpcClient(app, origin, await signIn(app, origin, "admin@example.com"));
    clusterId = (await admin.clusters.list())[0]?.id ?? "";
    defaultGroup = (await admin.nodeGroups.list({ clusterId }))[0]?.id ?? "";
    canaryGroup = (await admin.nodeGroups.create({ clusterId, name: "canary", isCanary: true })).id;
    siteId = (
      await admin.sites.create({
        name: "shop",
        domains: ["shop.current.test"],
        origins: [{ address: "origin.test" }],
      })
    ).site.id;
    const [a, b] = await ctx.db
      .insert(schema.node)
      .values(
        (
          [
            [canaryGroup, "edge-canary"],
            [defaultGroup, "edge-stable"],
          ] as const
        ).map(([nodeGroupId, name]) => ({
          clusterId,
          nodeGroupId,
          name,
          lastSeenAt: new Date(),
          supportedFeatures: [
            "tls-v1",
            "http01-v1",
            "rules-v1",
            "challenge-v1",
            "http3-v1",
            DEVELOPMENT_MODE_FEATURE,
            EXTENSIONS_FEATURE,
            EXTENSIONS_V2_FEATURE,
          ],
        })),
      )
      .returning();
    if (!a || !b) throw new Error("nodes missing");
    canary = { id: a.id, clusterId, nodeGroupId: canaryGroup };
    stable = { id: b.id, clusterId, nodeGroupId: defaultGroup };
    const latest = (await latestRevision(ctx.db, clusterId))?.revision ?? 0;
    await report(canary, latest);
    await report(stable, latest);
    await admin.clusters.setRolloutPolicy({ id: clusterId, ...policy });
  });
  afterAll(() => pglite.close());

  it("gives a certificate renewed in place to the canary node during a window", async () => {
    const first = await ctx.nodeCa.issueServerCertificate(["shop.current.test"]);
    const certificate = await admin.certificates.upload({
      name: "shop",
      chainPem: first.certificatePem,
      privateKeyPem: first.privateKeyPem,
    });
    await admin.https.update({
      id: siteId,
      settings: tlsSettings.parse({ certificateId: certificate.id }),
    });
    await admin.clusters.promoteRollout({ id: clusterId });
    await settle();
    await change();
    expect((await rollout()).state).toBe("canary");
    expect((await config(stable)).certificates.map((c) => c.sha256Fingerprint)).toEqual([
      certificate.fingerprint,
    ]);
    // Renewal in place, as the certificate worker does it.
    const renewed = await ctx.nodeCa.issueServerCertificate(["shop.current.test"]);
    const inspected = inspectCertificate(renewed.certificatePem, renewed.privateKeyPem);
    await ctx.db.transaction(async (tx) => {
      await tx
        .update(schema.certificate)
        .set({
          chainPem: renewed.certificatePem,
          privateKeyEnvelope: JSON.stringify(
            ctx.masterKey.seal(renewed.privateKeyPem, certificateKeyBinding(certificate.id)),
          ),
          fingerprint: inspected.fingerprint,
          notAfter: inspected.notAfter,
        })
        .where(eq(schema.certificate.id, certificate.id));
      await publishRevision(tx, {
        clusterId,
        reason: { code: "certificate_updated", params: { site: "shop" } },
        actor: systemActor,
      });
    });
    const candidate = await config(canary);
    expect(candidate.certificates.map((c) => c.sha256Fingerprint)).toEqual([inspected.fingerprint]);
    const served = await nodeCertificates(ctx, clusterId, [certificate.id]);
    expect(served.map((c) => c.sha256Fingerprint)).toEqual([inspected.fingerprint]);
    expect(served[0]?.privateKeyPem).toBe(renewed.privateKeyPem);
  });

  it("keeps the candidate with the window's canary nodes when node groups change", async () => {
    await admin.clusters.abortRollout({ id: clusterId });
    await settle();
    const first = await change();
    const group = (node: TestNode, nodeGroupId: string) =>
      ctx.db.update(schema.node).set({ nodeGroupId }).where(eq(schema.node.id, node.id));
    // The canary node leaves its group, the other node joins it during the window.
    await group(canary, defaultGroup);
    await group(stable, canaryGroup);
    const stableRevision = (await rollout()).stableRevision;
    expect((await target(canary))?.revision).toBe(first);
    expect((await target(stable))?.revision).toBe(stableRevision);
    // A replacement candidate goes to the same nodes.
    const second = await change();
    expect((await target(canary))?.revision).toBe(second);
    expect((await target(stable))?.revision).toBe(stableRevision);
    expect((await rollout()).canaryNodes).toEqual([
      expect.objectContaining({ id: canary.id, participating: true }),
      expect.objectContaining({ id: stable.id, participating: false }),
    ]);
    // Only the window's canary node decides it.
    await report(stable, second);
    await ctx.db
      .update(schema.nodeConfigStatus)
      .set({ state: "failed" })
      .where(eq(schema.nodeConfigStatus.nodeId, stable.id));
    expect(await evaluateRollout(ctx, clusterId)).toBe("canary");
    await report(stable, stableRevision ?? 0);
    await report(canary, second);
    await ctx.db
      .update(schema.nodeConfigStatus)
      .set({ state: "failed" })
      .where(eq(schema.nodeConfigStatus.nodeId, canary.id));
    expect(await evaluateRollout(ctx, clusterId)).toBe("rolled_back");
    const restored = (await rollout()).stableRevision;
    expect((await target(canary))?.revision).toBe(restored);
    await group(canary, canaryGroup);
    await group(stable, defaultGroup);
  });

  it("rolls back to the stable content without what was taken offline, removed or purged since", async () => {
    await settle();
    const create = async (name: string, domains: string[]) => {
      const id = (
        await admin.sites.create({ name, domains, origins: [{ address: "origin.test" }] })
      ).site.id;
      return id;
    };
    const blog = await create("blog", ["blog.current.test", "www.blog.current.test"]);
    const old = await create("old", ["old.current.test"]);
    await admin.clusters.promoteRollout({ id: clusterId });
    await settle();
    const before = await config(stable);
    expect(before.sites.map((s) => s.name).sort()).toEqual(["blog", "old", expect.any(String)]);
    const generation = before.sites.find((s) => s.id === siteId)?.cacheGeneration ?? 0n;
    // During the window: a domain is removed, a site disabled, the cache generation changed
    // (whole-site purges are node tasks now; generations bumped by older consoles remain).
    await change();
    await admin.sites.update({ id: blog, domains: ["blog.current.test"] });
    const withoutDomain = (await latestRevision(ctx.db, clusterId))?.revision ?? 0;
    await admin.sites.setEnabled({ id: old, enabled: false });
    await ctx.db
      .update(schema.site)
      .set({ cacheGeneration: sql`${schema.site.cacheGeneration} + 1` })
      .where(eq(schema.site.id, siteId));
    const candidate = (await rollout()).candidateRevision ?? 0;
    await report(canary, candidate);
    await ctx.db
      .update(schema.nodeConfigStatus)
      .set({ state: "failed" })
      .where(eq(schema.nodeConfigStatus.nodeId, canary.id));
    expect(await evaluateRollout(ctx, clusterId)).toBe("rolled_back");
    const restored = await config(stable);
    expect(restored.revision).toBeGreaterThan(candidate);
    expect(restored.sites.find((s) => s.id === old)).toBeUndefined();
    expect(restored.offlineHosts.map((h) => h.name)).toEqual(["old.current.test"]);
    expect(restored.sites.find((s) => s.id === blog)?.domains.map((d) => d.name)).toEqual([
      "blog.current.test",
    ]);
    expect(restored.sites.find((s) => s.id === siteId)?.cacheGeneration).toBe(generation + 1n);
    // The rest is the stable content: the rename stays with the rolled back candidate.
    expect(restored.sites.find((s) => s.id === siteId)?.name).toBe(
      before.sites.find((s) => s.id === siteId)?.name,
    );
    // An administrator's rollback keeps the current cache generation as well.
    await settle();
    await admin.clusters.rollback({ id: clusterId, revision: withoutDomain });
    const manual = await config(stable);
    expect(manual.sites.find((s) => s.id === siteId)?.cacheGeneration).toBe(generation + 1n);
    expect(manual.sites.find((s) => s.id === old)).toBeUndefined();
    // Deleting sites stops serving them on every node at once.
    await admin.sites.delete({ id: blog });
    await admin.sites.delete({ id: old });
    expect((await rollout()).candidateRevision).toBeNull();
    expect((await config(stable)).sites.map((s) => s.id)).toEqual([siteId]);
  });

  it("gives a purge and Under Attack to every node at once while a candidate waits", async () => {
    await settle();
    await change();
    const renamed = `site-${renames}`;
    const started = (await rollout()).windowStartedAt;
    const site = async (node: TestNode) => (await config(node)).sites.find((s) => s.id === siteId);
    const generation = (await site(stable))?.cacheGeneration ?? 0n;
    const platform = await admin.settings.protection();
    const revisions = (await rollout()).candidateRevision;
    // A whole-site purge is a node task: every node gets it, no revision is published.
    const purge = await admin.sites.purgeAll({ id: siteId });
    expect(purge.nodes.map((n) => n.nodeId).sort()).toEqual([canary.id, stable.id].sort());
    expect((await rollout()).candidateRevision).toBe(revisions);
    await admin.protection.update({ id: siteId, underAttack: true });
    await admin.settings.setProtection({
      ...platform,
      underAttack: true,
      underAttackChallenge: "pow",
    });
    const other = await config(stable);
    expect(other.sites[0]?.cacheGeneration).toBe(generation);
    expect(other.sites[0]?.protection?.underAttack).toBe(true);
    expect(other.platformProtection).toMatchObject({
      underAttack: true,
      underAttackChallenge: "pow",
    });
    expect(other.challengeKeys.length).toBeGreaterThan(0);
    expect(other.requiredFeatures).toContain("challenge-v1");
    // The rename still waits for the canary, whose window kept its start.
    expect(other.sites[0]?.name).not.toBe(renamed);
    expect(await rollout()).toMatchObject({ state: "canary", windowStartedAt: started });
    expect(await site(canary)).toMatchObject({
      name: renamed,
      cacheGeneration: generation,
      protection: expect.objectContaining({ underAttack: true }),
    });
    // Turning them off is just as immediate.
    await admin.settings.setProtection({ ...platform, underAttack: false });
    await admin.protection.update({ id: siteId, underAttack: false });
    const after = await config(stable);
    expect(after.sites[0]?.protection?.underAttack ?? false).toBe(false);
    expect(after.platformProtection?.underAttack ?? false).toBe(false);
    expect(after.sites[0]?.name).not.toBe(renamed);
  });

  it("gives development mode, its end and its expiry to every node at once while a candidate waits", async () => {
    await settle();
    await change();
    const renamed = `site-${renames}`;
    const started = (await rollout()).windowStartedAt;
    const site = async (node: TestNode) => (await config(node)).sites.find((s) => s.id === siteId);
    const on = async () => {
      await admin.developmentMode.set({ id: siteId, enabled: true });
      for (const node of [stable, canary]) {
        expect((await site(node))?.developmentMode?.expiresAt).toBeDefined();
        expect((await config(node)).requiredFeatures).toContain(DEVELOPMENT_MODE_FEATURE);
      }
    };
    await on();
    // The rename still waits for the canary, whose window kept its start.
    expect((await site(stable))?.name).not.toBe(renamed);
    expect(await rollout()).toMatchObject({ state: "canary", windowStartedAt: started });
    await admin.developmentMode.set({ id: siteId, enabled: false });
    for (const node of [stable, canary])
      expect((await site(node))?.developmentMode).toBeUndefined();
    // The worker's expiry is just as immediate.
    await on();
    expect(await expireDevelopmentModes(ctx, new Date(Date.now() + 4 * 3_600_000))).toBe(1);
    for (const node of [stable, canary])
      expect((await site(node))?.developmentMode).toBeUndefined();
    expect((await site(stable))?.name).not.toBe(renamed);
  });

  it("decides a window replaced by later changes when the first candidate's window ends", async () => {
    const { windowStartedAt } = await rollout();
    if (!windowStartedAt) throw new Error("no window");
    await change();
    const latest = await change();
    expect(await rollout()).toMatchObject({ candidateRevision: latest, windowStartedAt });
    const end = new Date(new Date(windowStartedAt).getTime() + 301_000);
    await report(canary, latest, end, new Date());
    await report(stable, (await rollout()).stableRevision ?? 0, end);
    // The canary node's statistics cover the window.
    await ctx.db.insert(schema.nodeStatsCursor).values({
      nodeId: canary.id,
      completeUntil: new Date(Math.ceil(end.getTime() / 60_000) * 60_000),
    });
    expect(await evaluateRollout(ctx, clusterId, end)).toBe("promoted");
    expect((await target(stable))?.revision).toBe(latest);
  });

  it("publishes a purge without a running window as the stable revision of every node", async () => {
    await settle();
    const { row } = await ctx.db.transaction(async (tx) => {
      await tx
        .update(schema.site)
        .set({ cacheGeneration: sql`${schema.site.cacheGeneration} + 1` })
        .where(eq(schema.site.id, siteId));
      return publishRevision(tx, {
        clusterId,
        reason: { code: "site_purged", params: { site: "shop" } },
        actor: systemActor,
      });
    });
    expect(await rollout()).toMatchObject({ state: "promoted", candidateRevision: null });
    expect((await target(stable))?.revision).toBe(row.revision);
    expect((await target(canary))?.revision).toBe(row.revision);
  });

  it("keeps the global extension stop on stable nodes, automatic rollback and explicit rollback", async () => {
    await admin.extensionKeys.add({ publisher: "example.org", key: PUBLIC_JWK });
    await admin.extensions.install({ package: PACKAGE.toString("base64"), signature: SIGNATURE });
    await admin.extensions.update({ id: "hello-header", enabled: true });
    await admin.extensions.updateSite({ siteId, id: "hello-header", enabled: true });
    await admin.clusters.promoteRollout({ id: clusterId });
    await settle();
    const enabledRevision = (await target(stable))?.revision ?? 0;
    const enabled = await config(stable);
    expect(enabled.extensionsDisabled).toBe(false);
    expect(enabled.extensions.map((extension) => extension.scope || "site")).toEqual(["site"]);
    expect(enabled.sites.find((site) => site.id === siteId)?.extensions).toHaveLength(1);
    await change();
    await admin.extensions.updateSettings({ disabled: true });
    expect((await rollout()).state).toBe("canary");
    for (const node of [stable, canary]) expect((await config(node)).extensionsDisabled).toBe(true);
    const candidate = (await rollout()).candidateRevision ?? 0;
    await report(canary, candidate);
    await ctx.db
      .update(schema.nodeConfigStatus)
      .set({ state: "failed" })
      .where(eq(schema.nodeConfigStatus.nodeId, canary.id));
    expect(await evaluateRollout(ctx, clusterId)).toBe("rolled_back");
    for (const node of [stable, canary]) expect((await config(node)).extensionsDisabled).toBe(true);
    await admin.clusters.rollback({ id: clusterId, revision: enabledRevision });
    expect(await admin.extensions.settings()).toEqual({ disabled: true, cacheOnly: true });
    for (const node of [stable, canary]) expect((await config(node)).extensionsDisabled).toBe(true);
  });

  it("stops extensions retained only by stable history after their current binding and package are removed", async () => {
    await admin.extensions.updateSettings({ disabled: false });
    await settle();
    await admin.extensions.updateSite({ siteId, id: "hello-header", enabled: false });
    expect((await rollout()).state).toBe("canary");
    expect(
      (await config(stable)).sites.find((site) => site.id === siteId)?.extensions,
    ).toHaveLength(1);
    await admin.extensions.uninstall({ id: "hello-header" });
    await admin.extensions.updateSettings({ disabled: true });
    const historical = await config(stable);
    expect(historical.extensions).toHaveLength(1);
    expect(historical.extensionsDisabled).toBe(true);
    expect((await config(canary)).extensions).toEqual([]);
  });
});
