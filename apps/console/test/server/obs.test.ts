import { schema } from "@edgeweir/db";
import { expect, it } from "vitest";
import { createApp } from "../../src/server/app";
import { openObs } from "../../src/server/services/obs";
import { createTestContext, rpcClient, rpcError, setupPlatform, signIn } from "./helpers";

it("requires OBS support, binds each envelope and refuses implicit removal", async () => {
  const { ctx, client } = await createTestContext();
  try {
    const app = createApp(ctx);
    await setupPlatform(ctx);
    const admin = rpcClient(
      app,
      ctx.env.EDGEWEIR_PUBLIC_URL,
      await signIn(app, ctx.env.EDGEWEIR_PUBLIC_URL, "admin@example.com"),
    );
    const clusterId = (await admin.clusters.list())[0]?.id ?? "";
    const target = {
      bucket: "assets",
      region: "cn-north-4",
      prefix: "p/",
      defaultObject: "index.html",
    } as const;
    const credentials = {
      accessKeyId: "fixtureObsUser",
      secretAccessKey: "fixtureObsSecret",
      securityToken: "fixtureObsToken",
    };
    const origin = {
      kind: "obs",
      scheme: "https",
      address: "assets.obs.cn-north-4.myhuaweicloud.com",
      obs: { ...target, ...credentials, credentialsAction: "replace" },
    } as const;
    const create = () => admin.sites.create({ domains: ["assets.test"], origins: [origin] });
    expect((await rpcError(create())).code).toBe("NODE_CAPABILITY_REQUIRED");
    await ctx.db
      .insert(schema.node)
      .values({ clusterId, name: "obs", supportedFeatures: ["origin-obs-v1"] });
    const { site } = await create();
    const id = site.id,
      originId = site.origins[0]?.id ?? "";
    const exported = await admin.siteTemplates.exportSnapshot({
      siteId: id,
      parts: ["originSettings"],
    });
    expect(exported.snapshot.parts.originSettings).toBeDefined();
    expect(JSON.stringify(exported)).not.toContain("obs");
    const rows = await ctx.db.select().from(schema.origin);
    expect(openObs(ctx.masterKey, rows[0] as typeof schema.origin.$inferSelect, id)).toEqual(
      credentials,
    );
    for (const s of Object.values(credentials))
      expect(
        JSON.stringify([site, exported, rows, await ctx.db.select().from(schema.auditLog)]),
      ).not.toContain(s);
    expect(
      (
        await rpcError(
          admin.sites.update({ id, origins: [{ address: origin.address, scheme: "https" }] }),
        )
      ).code,
    ).toBe("OBS_INVALID");
    const keep = {
      ...origin,
      obs: { ...target, originId, credentialVersion: 1, credentialsAction: "keep", prefix: "new/" },
    } as const;
    const changed = await admin.sites.update({ id, origins: [keep] });
    expect(changed.site.cacheGeneration).toBeGreaterThan(site.cacheGeneration);
    const rotated = await admin.sites.update({
      id,
      origins: [{ ...origin, obs: { ...origin.obs, originId, credentialVersion: 1 } }],
    });
    expect(rotated.site.origins[0]?.obs?.credentialVersion).toBe(2);
    expect((await rpcError(admin.sites.update({ id, origins: [keep] }))).code).toBe("OBS_INVALID");
    const cleared = await admin.sites.update({
      id,
      origins: [{ address: "plain.test", obs: { credentialsAction: "clear", originId } }],
    });
    expect(cleared.site.origins[0]?.obs).toBeUndefined();
    expect((await ctx.db.select().from(schema.origin))[0]?.obsSecretEnvelope).toBeNull();
  } finally {
    await client.close();
  }
});
