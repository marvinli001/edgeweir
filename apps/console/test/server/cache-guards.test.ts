import "reflect-metadata";
import { decodeNodeConfig } from "@edgeweir/config-compiler";
import { schema } from "@edgeweir/db";
import { eq } from "drizzle-orm";
import { expect, it } from "vitest";
import { createApp } from "../../src/server/app";
import { bindingPolicy, compileBindingPlan, loadBinding } from "../../src/server/services/dns";
import { latestRevision } from "../../src/server/services/revisions";
import { PUBLIC_JWK, signPackage, ustar } from "./extension-fixtures";
import { createTestContext, rpcClient, rpcError, setupPlatform, signIn } from "./helpers";

it("binds signed cache constraints independently of package and activation", async () => {
  const { ctx, client } = await createTestContext();
  try {
    const app = createApp(ctx),
      origin = ctx.env.EDGEWEIR_PUBLIC_URL;
    await setupPlatform(ctx);
    const api = rpcClient(app, origin, await signIn(app, origin, "admin@example.com"));
    const siteId = (
      await api.sites.create({
        domains: ["local.example.test"],
        origins: [{ address: "origin.example.test" }],
      })
    ).site.id;
    const clusterId = (await api.clusters.list())[0]?.id ?? "";
    const original = await latestRevision(ctx.db, clusterId);
    if (!original) throw new Error("missing revision");
    const features = ["extensions-v1", "extensions-v2"];
    const [node] = await ctx.db
      .insert(schema.node)
      .values({ clusterId, name: "example", supportedFeatures: features })
      .returning();
    if (!node) throw new Error("missing node");
    await ctx.db.insert(schema.nodeIp).values({ nodeId: node.id, address: "8.8.1.1" });
    const policy = {
      ...bindingPolicy(await loadBinding(ctx.db, clusterId)),
      mode: "manual" as const,
      domain: "edge.example.test",
    };
    const scheduled = async () =>
      (await compileBindingPlan(ctx.db, clusterId, policy)).records.some(
        (r) => r.data === "8.8.1.1",
      );
    expect(await scheduled()).toBe(true);
    await api.extensionKeys.add({ publisher: "example.org", key: PUBLIC_JWK, label: "test" });
    const id = "local-only";
    const pack = (version: string, member: string) => {
      const m = {
        format: "edgeweir-node-extension-v1",
        id,
        version,
        publisher: "example.org",
        name: { en: "Local only" },
        requires: { lua_api: 2, node: "=1.11.0-rc.0" },
        hooks: ["cache_check", "endpoint", "header_filter", "log"],
        endpoints: [{ path: "rules.json", methods: ["GET", "HEAD"] }],
        capabilities: ["response_headers", "cache_only"],
        cache_only: { header: "Example-Load-Tags", member },
      };
      const bytes = ustar({
        "manifest.json": JSON.stringify(m),
        "lua/main.lua": "return {cache_check=function(ew) return ew.req.path()=='/read' end}",
      });
      return { package: bytes.toString("base64"), signature: signPackage(bytes, m) };
    };
    await api.extensions.install(pack("1.0.0", "read-local-v1"));
    expect((await api.extensions.get({ id })).manifest.requires.node).toBe("=1.11.0-rc.0");
    const binding = { siteId, id, enabled: true, config: {} };
    expect((await rpcError(api.extensions.updateSite(binding))).code).toBe(
      "NODE_CAPABILITY_REQUIRED",
    );
    await ctx.db
      .update(schema.node)
      .set({ supportedFeatures: [...features, "extensions-cache-only-v1"] })
      .where(eq(schema.node.id, node.id));
    await api.extensions.update({ id, enabled: true });
    expect((await api.extensions.updateSite(binding)).protection?.ready).toBe(false);
    expect((await rpcError(api.extensions.install(pack("2.0.0", "another")))).code).toBe(
      "EXTENSION_SCOPE_CHANGE",
    );
    await api.extensions.updateSite({ ...binding, enabled: false });
    await api.extensions.uninstall({ id });
    await api.clusters.rollback({ id: clusterId, revision: original.revision });
    const revision = await latestRevision(ctx.db, clusterId);
    if (!revision) throw new Error("missing rollback");
    const ir = decodeNodeConfig(revision.ir);
    expect(ir.extensions).toEqual([]);
    expect(ir.requiredFeatures).toContain("extensions-cache-only-v1");
    expect(ir.sites[0]?.extensions.map((e) => e.id)).toEqual(["_cache_only"]);
    expect(JSON.parse(ir.sites[0]?.extensions[0]?.configJson ?? "{}").records).toMatchObject([
      { id, member: "read-local-v1", ready: false },
    ]);
    await ctx.db.insert(schema.nodeConfigStatus).values({
      nodeId: node.id,
      appliedRevision: original.revision,
      appliedContentHash: original.contentHash,
      state: "applied",
      dataPlaneHealthy: true,
      revisionReceiptVerified: true,
    });
    expect(await scheduled()).toBe(false);
    await ctx.db
      .update(schema.nodeConfigStatus)
      .set({
        appliedRevision: revision.revision,
        appliedContentHash: revision.contentHash,
      })
      .where(eq(schema.nodeConfigStatus.nodeId, node.id));
    expect(await scheduled()).toBe(false);
    await ctx.db
      .update(schema.node)
      .set({ lastSeenAt: new Date() })
      .where(eq(schema.node.id, node.id));
    expect(await scheduled()).toBe(true);
    await ctx.db
      .update(schema.nodeConfigStatus)
      .set({ revisionReceiptVerified: false })
      .where(eq(schema.nodeConfigStatus.nodeId, node.id));
    expect(await scheduled()).toBe(false);
  } finally {
    await client.close();
  }
}, 30000);
