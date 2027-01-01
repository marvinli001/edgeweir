import { create } from "@bufbuild/protobuf";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { mcpProcedureAllowed, ruleInput } from "@edgeweir/contract";
import { schema } from "@edgeweir/db";
import { AccessLogSchema } from "@edgeweir/proto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import vector from "../../../../packages/rule-engine/test/replay-vectors.json" with {
  type: "json",
};
import { createApp } from "../../src/server/app";
import { ingestLogs } from "../../src/server/services/access-logs";
import {
  type ApiClient,
  createTestContext,
  rpcClient,
  rpcError,
  setupPlatform,
  signIn,
} from "./helpers";

describe("rule simulation", async () => {
  const { ctx, client } = await createTestContext();
  const app = createApp(ctx),
    origin = ctx.env.EDGEWEIR_PUBLIC_URL;
  let admin: ApiClient, id: string, other: string, key: string, ruleId: string, ref: string;
  const now = new Date();
  const source = { kind: "synthetic", sample: vector.sample } as const;
  const request = (body: unknown, headers: Record<string, string> = {}, site = id) =>
    app.request(origin + "/api/v1/sites/" + site + "/rules/simulate", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": key, ...headers },
      body: JSON.stringify(body),
    });
  beforeAll(async () => {
    await setupPlatform(ctx);
    admin = rpcClient(app, origin, await signIn(app, origin, "admin@example.com"));
    key = (await admin.accessKeys.create({ name: "replay", scope: "read" })).key;
    const site = async (name: string) =>
      (
        await admin.sites.create({
          name,
          domains: [name + ".example"],
          origins: [{ address: "origin.test" }],
        })
      ).site;
    const first = await site("test");
    id = first.id;
    other = (await site("other")).id;
    const rules = (scope: string) =>
      vector.rules
        .filter((r) => r.scope === scope)
        .map((r) =>
          ruleInput.parse({
            name: r.id,
            phase: r.phase,
            expression: r.condition,
            action: r.action,
            enabled: true,
          }),
        );
    await admin.platformRules.save({ rules: rules("platform") });
    const saved = await admin.rules.save({ id, rules: rules("site") });
    ruleId = saved[0]?.id ?? "";
    const [node] = await ctx.db
      .insert(schema.node)
      .values({ name: "replay", clusterId: first.clusterId })
      .returning();
    if (!node) throw new Error("missing node");
    await ctx.db.update(schema.site).set({ logSampleRate: 10000 }).where(eq(schema.site.id, id));
    expect(
      await ingestLogs(
        ctx,
        node,
        1n,
        [
          create(AccessLogSchema, {
            siteId: id,
            time: timestampFromDate(now),
            clientIp: "192.0.2.1",
            method: "GET",
            host: "test.example",
            path: "/a/b",
            status: 403,
            sampleRate: 10000,
            wafRuleIds: [10001],
            wafBlocked: true,
            blockReason: "crs",
          }),
        ],
        now.getTime(),
      ),
    ).toBe(1);
    ref = node.id + "/1/0";
  });
  afterAll(() => client.close());
  const snapshot = async () => ({
    revisions: await ctx.db
      .select({ revision: schema.configRevision.revision })
      .from(schema.configRevision),
    bans: await ctx.db.select().from(schema.ipBan),
    cache: await ctx.db.select({ generation: schema.site.cacheGeneration }).from(schema.site),
    keys: await ctx.db.select().from(schema.idempotencyKey),
    logs: await ctx.db.select().from(schema.accessLog),
    rules: await ctx.db.select().from(schema.edgeRule),
  });
  it("02c evaluates the shared vector with a read key without applying the candidate", async () => {
    const before = await snapshot();
    const response = await request({
      mode: "pipeline",
      source,
      assumptions: { admission: "pass", bans: "pass" },
      ruleId,
      candidate: {
        name: "set",
        phase: "request-transform",
        enabled: true,
        expression: "true",
        action: { kind: "request_header", header: "x-stage", value: "changed" },
      },
    });
    const result = (await response.json()) as Awaited<ReturnType<ApiClient["rules"]["simulate"]>>;
    expect(result).toMatchObject({
      baseline: { action: "block", status: 451 },
      candidate: { action: "continue" },
    });
    expect(result.bulkRedirectPath).toBe("original");
    expect(result.baseline.steps.filter((s) => s.match === true).map((s) => s.action)).toEqual([
      "rewrite",
      "request_header",
      "block",
      "response_header",
    ]);
    expect(result.firstDifference).toBe(ruleId);
    for (const step of result.baseline.steps.filter((s) => s.scope === "platform")) {
      expect(step.fields).toBeUndefined();
      expect(step.changes).toBeUndefined();
    }
    expect(JSON.stringify(result)).not.toContain("changed.js");
    expect(
      (await request({ mode: "pipeline", source }, { "idempotency-key": "replay" })).status,
    ).toBe(400);
    expect(await snapshot()).toEqual(before);
    expect(
      (
        await app.request(origin + "/api/v1/sites/" + id + "/rules", {
          method: "PUT",
          headers: { "x-api-key": key, "content-type": "application/json" },
          body: '{"rules":[]}',
        })
      ).status,
    ).toBe(403);
  });
  it("02b distinguishes old logs, missing response and body from observed CRS evidence", async () => {
    const result = await admin.rules.simulate({
      id,
      mode: "single",
      source: { kind: "log", ref, time: now.toISOString() },
      baseRevision: 9999,
      candidate: ruleInput.parse({
        name: "check",
        enabled: true,
        phase: "waf-custom",
        expression:
          'http.request.uri.query eq "" or http.request.body.raw eq "" or http.request.headers["x"] eq ""',
        action: { kind: "block" },
      }),
    });
    expect(result.observed).toMatchObject({ wafRuleIds: [10001], wafBlocked: true, status: 403 });
    expect(result.limitations).toContain("revision_unavailable");
    expect(result.candidate?.steps[0]).toMatchObject({
      match: "unknown",
      fields: {
        "http.request.uri.query": "disabled",
        "http.request.body.raw": "missing",
        "http.request.headers.x": "disabled",
      },
    });
  });
  it("keeps the retained revision separate and disables an existing rule in memory", async () => {
    const original = await admin.rules.simulate({
      id,
      mode: "pipeline",
      source: { kind: "synthetic", sample: { ...vector.sample, scheme: "http" } },
    });
    expect(original.baseline.action).toBe("unknown");
    const result = await admin.rules.simulate({
      id,
      mode: "pipeline",
      baseRevision: original.revision,
      source: { kind: "synthetic", sample: { ...vector.sample, scheme: "http" } },
      assumptions: { admission: "pass", bans: "pass" },
      candidate: { ruleId, enabled: false },
    });
    expect(result.limitations).toContain("revision_rules_and_lists");
    expect(result.candidate?.steps.find((s) => s.ruleId === ruleId)?.reason).toBe("disabled");
    expect(result.candidate?.action).toBe("unknown");
  });
  it("02d rejects cross-site references, secrets, oversized bytes and deleted sites", async () => {
    const body = {
      mode: "pipeline",
      source: { kind: "log", ref, time: now.toISOString() },
    } as const;
    expect((await request(body, {}, other)).status).toBe(404);
    const [platform] = await admin.platformRules.get();
    const denied = await request({ mode: "single", ruleId: platform?.id, source });
    expect(denied.status).toBe(404);
    expect(await denied.text()).not.toContain("x-stage");
    expect((await request({ mode: "single", ruleId, source }, {}, other)).status).toBe(404);
    expect(
      (
        await request({
          mode: "single",
          ruleId,
          source: { kind: "synthetic", sample: { body: "界".repeat(5462) } },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await request({
          mode: "pipeline",
          source: { kind: "synthetic", sample: { headers: { Cookie: "redacted" } } },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await request({
          mode: "pipeline",
          source: { kind: "synthetic", sample: { query: "x".repeat(65536) } },
        })
      ).status,
    ).toBe(413);
    for (const action of [
      { kind: "block", ignored: true },
      { kind: "ban", banScope: "platform", banSeconds: 60 },
    ]) {
      expect(
        (
          await request({
            mode: "single",
            source,
            candidate: { phase: "waf-custom", name: "reject", expression: "true", action },
          })
        ).status,
      ).toBe(400);
    }
    expect(mcpProcedureAllowed("rules.simulate")).toBe(false);
    await admin.sites.delete({ id });
    expect((await rpcError(admin.rules.simulate({ id, ...body }))).code).toBe("SITE_NOT_FOUND");
  });
});
