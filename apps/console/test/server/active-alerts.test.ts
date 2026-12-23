import { schema } from "@edgeweir/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/server/app";
import {
  raisePlatformAlert,
  resolvePlatformAlert,
} from "../../src/server/services/platform-alerts";
import { raiseCcAlert } from "../../src/server/services/security";
import { type ApiClient, createTestContext, rpcClient, setupPlatform, signIn } from "./helpers";

describe("current alerts", async () => {
  const { ctx, client } = await createTestContext();
  const app = createApp(ctx);
  const origin = ctx.env.EDGEWEIR_PUBLIC_URL;
  let admin: ApiClient;
  beforeAll(async () => {
    await setupPlatform(ctx);
    admin = rpcClient(app, origin, await signIn(app, origin, "admin@example.com"));
  });
  afterAll(() => client.close());

  it("keeps a firing alert beyond the history window until it resolves", async () => {
    const [cluster] = await admin.clusters.list();
    if (!cluster) throw new Error("missing default cluster");
    const kind = "dns_reconcile_failed";
    const key = `${kind}/platform/${cluster.id}`;
    const start = new Date("2026-01-01T00:00:00Z");
    await raisePlatformAlert(ctx.db, kind, cluster.id, cluster.name, start);
    await ctx.db.insert(schema.alertEvent).values(
      Array.from({ length: 100 }, (_, i) => ({
        kind: "node_offline",
        resourceId: crypto.randomUUID(),
        status: "resolved",
        payload: { siteName: `node-${i}`, domain: "" },
        occurredAt: new Date(start.getTime() + i + 1),
      })),
    );

    const history = await admin.alerts.events({});
    expect(history).toHaveLength(100);
    expect(history.every((event) => event.kind === "node_offline")).toBe(true);
    expect(await admin.alerts.active()).toContainEqual({
      key,
      kind,
      resourceId: cluster.id,
      objectName: cluster.name,
      startedAt: start.toISOString(),
    });

    const recovery = new Date(start.getTime() + 101);
    await resolvePlatformAlert(ctx.db, kind, cluster.id, cluster.name, recovery);
    expect((await admin.alerts.active()).map((alert) => alert.key)).not.toContain(key);
    expect((await admin.alerts.events({}))[0]).toMatchObject({
      kind,
      status: "resolved",
      occurredAt: recovery.toISOString(),
    });
  });

  it("shows the site and original start time after the firing event expires", async () => {
    const { site } = await admin.sites.create({
      name: "Long-running alert",
      domains: ["long-alert.test"],
      origins: [{ address: "origin.test" }],
    });
    const start = new Date("2025-01-01T00:00:00Z");
    await raiseCcAlert(ctx.db, site, start);
    await ctx.db.delete(schema.alertEvent).where(eq(schema.alertEvent.siteId, site.id));
    expect(await admin.alerts.active()).toContainEqual(
      expect.objectContaining({
        kind: "cc_mitigation",
        resourceId: site.id,
        objectName: site.name,
        startedAt: start.toISOString(),
      }),
    );
  });

  it("isolates alerts and changes by site and reconciles only the matching creation", async () => {
    const requestId = crypto.randomUUID();
    const { site } = await admin.sites.create({
      requestId,
      domains: ["checked-create.test"],
      origins: [{ address: "origin.test" }],
    });
    const { site: other } = await admin.sites.create({
      domains: ["another-create.test"],
      origins: [{ address: "origin.test" }],
    });
    await raiseCcAlert(ctx.db, site, new Date());
    await raiseCcAlert(ctx.db, other, new Date());
    expect(
      (await admin.alerts.active({ siteId: site.id })).map((alert) => alert.resourceId),
    ).toEqual([site.id]);
    const changes = await admin.auditLogs.list({ siteId: site.id, limit: 1 });
    expect(changes.items[0]?.targetId).toBe(site.id);
    const result = await admin.auditLogs.list({ siteCreateRequestId: requestId });
    expect(result.total).toBe(1);
    expect(result.items[0]).toMatchObject({ action: "site.create", targetId: site.id });
    expect(
      (await admin.auditLogs.list({ siteId: other.id, siteCreateRequestId: requestId })).total,
    ).toBe(0);
    expect((await admin.auditLogs.list({ siteCreateRequestId: crypto.randomUUID() })).total).toBe(
      0,
    );
  });

  it("exposes the REST view to a read-only AccessKey and requires authentication", async () => {
    const url = `${origin}/api/v1/alerts/active`;
    expect((await app.request(url)).status).toBe(401);
    const reader = await admin.accessKeys.create({ name: "current alerts", scope: "read" });
    const auditCount = (await admin.auditLogs.list({})).total;
    const response = await app.request(url, { headers: { "x-api-key": reader.key } });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(await admin.alerts.active());
    expect((await admin.auditLogs.list({})).total).toBe(auditCount);
  });
});
