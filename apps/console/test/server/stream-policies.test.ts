import { decodeNodeConfig } from "@edgeweir/config-compiler";
import {
  API_SECURITY_DEFAULTS,
  API_SECURITY_FEATURE,
  STREAM_POLICIES_FEATURE,
  type StreamPolicy,
  streamPreview,
} from "@edgeweir/contract";
import { schema } from "@edgeweir/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/server/app";
import { latestRevision } from "../../src/server/services/revisions";
import {
  type ApiClient,
  createTestContext,
  rpcClient,
  rpcError,
  setupPlatform,
  signIn,
} from "./helpers";

describe("stream policy delivery", async () => {
  const { ctx, client } = await createTestContext();
  const app = createApp(ctx);
  const origin = ctx.env.EDGEWEIR_PUBLIC_URL;
  let admin: ApiClient;
  let clusterId: string;
  const host = "chat.test";
  const ai: StreamPolicy = {
    host,
    pathPrefix: "/chat",
    methods: ["POST"],
    requestBuffering: true,
    responseBuffering: false,
    bypassCache: true,
    idleTimeoutSeconds: 300,
  };
  const upload = { ...ai, requestBuffering: false };
  const sse: StreamPolicy = { ...ai, methods: ["GET"], idleTimeoutSeconds: 120 };
  const create = (domain: string) =>
    admin.sites.create({ domains: [domain], origins: [{ address: "origin.test" }] });
  const features = (supportedFeatures: string[]) =>
    ctx.db
      .update(schema.node)
      .set({ supportedFeatures })
      .where(eq(schema.node.clusterId, clusterId));
  const supported = [
    STREAM_POLICIES_FEATURE,
    API_SECURITY_FEATURE,
    "modsecurity-v1",
    "rules-body-v1",
  ];
  const config = async () =>
    decodeNodeConfig((await latestRevision(ctx.db, clusterId))?.ir ?? new Uint8Array());
  const save = async (id: string, streamPolicies: StreamPolicy[]) => {
    const { previewHash } = await admin.sites.previewStreamPolicies({ id, streamPolicies });
    return admin.sites.update({ id, streamPolicies, streamPreviewHash: previewHash });
  };
  beforeAll(async () => {
    await setupPlatform(ctx);
    admin = rpcClient(app, origin, await signIn(app, origin, "admin@example.com"));
    clusterId = (await admin.clusters.list())[0]?.id ?? "";
    await ctx.db
      .insert(schema.node)
      .values({ clusterId, name: "edge-stream", supportedFeatures: supported });
  });
  afterAll(() => client.close());
  it("previews via OpenAPI, rejects stale and altered inputs and preserves policies on legacy writes", async () => {
    const {
      site: { id },
    } = await create(host);
    const writer = await admin.accessKeys.create({ name: "streams", scope: "write" });
    const streamPolicies = [ai];
    const endpoint = `${origin}/api/v1/sites/${id}/stream-policies/preview`;
    for (const invalid of [
      { streamPolicies, expectedUpdatedAt: new Date().toISOString() },
      { streamPolicies: [{ ...ai, match: "prefix" }] },
    ]) {
      const response = await app.request(endpoint, {
        method: "POST",
        headers: { "x-api-key": writer.key, "content-type": "application/json" },
        body: JSON.stringify(invalid),
      });
      expect(response.status).toBe(400);
    }
    const result = await app.request(endpoint, {
      method: "POST",
      headers: { "x-api-key": writer.key, "content-type": "application/json" },
      body: JSON.stringify({ streamPolicies, request: { host, path: "/chat/x", method: "POST" } }),
    });
    expect(result.status).toBe(200);
    const preview = streamPreview.parse(await result.json());
    expect(preview).toMatchObject({ matchedPolicy: 0, conflicts: [], available: true });
    expect((await admin.sites.get({ id })).streamPolicies).toBeUndefined();
    const patch = { id, streamPolicies, streamPreviewHash: preview.previewHash };
    expect((await rpcError(admin.sites.update({ ...patch, streamPolicies: [upload] }))).code).toBe(
      "STREAM_PREVIEW_STALE",
    );
    expect((await rpcError(admin.sites.update(patch))).code).toBe("STREAM_PREVIEW_STALE");
    const applied = await app.request(`${origin}/api/v1/sites/${id}`, {
      method: "PATCH",
      headers: { "x-api-key": writer.key, "content-type": "application/json" },
      body: JSON.stringify({ streamPolicies, streamPreviewHash: preview.previewHash }),
    });
    expect(applied.status).toBe(200);
    expect(await applied.json()).toMatchObject({ site: { streamPolicies } });
    expect((await config()).requiredFeatures).toContain(STREAM_POLICIES_FEATURE);
    expect(
      (await admin.sites.update({ id, originSettings: { grpc: false } })).site.streamPolicies,
    ).toEqual(streamPolicies);
    expect((await rpcError(admin.sites.update({ id, domains: ["other.test"] }))).code).toBe(
      "STREAM_POLICY_CONFLICT",
    );
    const stale = await admin.sites.previewStreamPolicies({ id, streamPolicies });
    expect(
      (
        await rpcError(
          admin.sites.update({
            id,
            streamPolicies: [upload],
            streamPreviewHash: stale.previewHash,
          }),
        )
      ).code,
    ).toBe("STREAM_PREVIEW_STALE");
    await admin.sites.update({ id, name: "renamed" });
    expect(
      (
        await rpcError(
          admin.sites.update({ id, streamPolicies, streamPreviewHash: stale.previewHash }),
        )
      ).code,
    ).toBe("STREAM_PREVIEW_STALE");
    await save(id, []);
    expect((await config()).requiredFeatures).not.toContain(STREAM_POLICIES_FEATURE);
  });
  it("checks disabled sites and serializes competing previews", async () => {
    const domain = "disabled.test";
    const {
      site: { id },
    } = await create(domain);
    const streamPolicies = [{ ...upload, host: domain }];
    await admin.sites.setEnabled({ id, enabled: false });
    const { previewHash } = await admin.sites.previewStreamPolicies({ id, streamPolicies });
    const change = () => admin.sites.update({ id, streamPolicies, streamPreviewHash: previewHash });
    const results = await Promise.allSettled([change(), change()]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.find((r) => r.status === "rejected")?.reason).toMatchObject({
      code: "STREAM_PREVIEW_STALE",
    });
    expect((await rpcError(admin.waf.update({ id, mode: "block" }))).code).toBe(
      "STREAM_POLICY_CONFLICT",
    );
    expect((await config()).sites.some((s) => s.id === id)).toBe(false);
    await save(id, []);
  });
  it("04b rejects body inspection in both directions but preserves AI POST inspection", async () => {
    const domain = "upload.test";
    const {
      site: { id },
    } = await create(domain);
    const streamPolicies = [{ ...upload, host: domain }];
    await admin.waf.update({ id, mode: "block" });
    expect(
      (await admin.sites.previewStreamPolicies({ id, streamPolicies })).conflicts,
    ).toContainEqual({ policy: 0, field: "requestBuffering", source: "waf.requestBodyLimit" });
    expect((await rpcError(save(id, streamPolicies))).code).toBe("STREAM_POLICY_CONFLICT");
    await save(id, [{ ...ai, host: domain }]);
    expect((await config()).sites.find((s) => s.id === id)?.waf?.mode).toBe("block");
    await admin.waf.update({ id, mode: "off" });
    await save(id, streamPolicies);
    expect((await rpcError(admin.waf.update({ id, mode: "detect" }))).code).toBe(
      "STREAM_POLICY_CONFLICT",
    );
    const settings = structuredClone(API_SECURITY_DEFAULTS);
    settings.graphql.mode = "observe";
    settings.graphql.pathPrefixes = ["/chat"];
    expect((await rpcError(admin.apiSecurity.update({ id, settings }))).code).toBe(
      "STREAM_POLICY_CONFLICT",
    );
    const rules = [
      {
        name: "form",
        phase: "waf-custom" as const,
        enabled: true,
        expression: 'form_value("q") eq "x"',
        action: { kind: "block", statusCode: 403 } as const,
      },
    ];
    expect((await rpcError(admin.rules.save({ id, rules }))).code).toBe("STREAM_POLICY_CONFLICT");
    expect((await admin.waf.get({ id })).mode).toBe("off");
    await save(id, []);
  });
  it("checks admission and promotion again after a node loses its capability", async () => {
    const domain = "canary.test";
    const {
      site: { id },
    } = await create(domain);
    const [old] = await ctx.db
      .insert(schema.node)
      .values({
        clusterId,
        name: "old",
        status: "disabled",
        supportedFeatures: [],
      })
      .returning();
    if (!old) throw new Error("missing old node");
    const group = await admin.nodeGroups.create({ clusterId, name: "canary", isCanary: true });
    await ctx.db.insert(schema.node).values({
      clusterId,
      name: "preview",
      nodeGroupId: group.id,
      lastSeenAt: new Date(),
      supportedFeatures: supported,
    });
    const policy = {
      id: clusterId,
      enabled: true,
      windowSeconds: 300,
      autoPromote: false,
      errorRatioMultiplier: 2,
      errorRatioFloor: 0.05,
      minRequests: 10,
    };
    await admin.clusters.setRolloutPolicy(policy);
    const { revision } = await save(id, [{ ...ai, host: domain }]);
    expect((await admin.clusters.rollout({ id: clusterId })).candidateRevision).toBe(
      revision.revision,
    );
    expect((await rpcError(admin.nodes.enable({ id: old.id }))).code).toBe(
      "NODE_CAPABILITY_REQUIRED",
    );
    await features([]);
    expect((await rpcError(admin.clusters.promoteRollout({ id: clusterId }))).code).toBe(
      "NODE_CAPABILITY_REQUIRED",
    );
    await features(supported);
    await admin.clusters.promoteRollout({ id: clusterId });
    await admin.clusters.setRolloutPolicy({ ...policy, enabled: false });
    await save(id, []);
  });
  it("04c/04d refuses cache overlap and old nodes even on a second site, permits clearing", async () => {
    const domain = "events.test";
    const {
      site: { id },
    } = await create(domain);
    const streamPolicies = [{ ...sse, host: domain }];
    const cacheRules = [{ pathPrefixes: ["/chat"], action: "cache" as const }];
    await admin.sites.update({ id, cacheRules });
    expect((await rpcError(save(id, streamPolicies))).code).toBe("STREAM_POLICY_CONFLICT");
    await admin.sites.update({ id, cacheRules: [{ pathPrefixes: ["/static"] }] });
    await save(id, streamPolicies);
    expect((await rpcError(admin.sites.update({ id, cacheRules }))).code).toBe(
      "STREAM_POLICY_CONFLICT",
    );
    await features([]);
    expect((await admin.sites.features({ id })).streamPolicies.available).toBe(false);
    expect(
      (await rpcError(save(id, [{ ...sse, host: domain, idleTimeoutSeconds: 180 }]))).code,
    ).toBe("NODE_CAPABILITY_REQUIRED");
    expect(
      (
        await rpcError(
          admin.sites.create({
            domains: ["two.test"],
            origins: [{ address: "origin.test" }],
            streamPolicies: [{ ...sse, host: "two.test" }],
          }),
        )
      ).code,
    ).toBe("NODE_CAPABILITY_REQUIRED");
    await save(id, []);
    expect((await config()).requiredFeatures).not.toContain(STREAM_POLICIES_FEATURE);
    await features(supported);
  });
});
