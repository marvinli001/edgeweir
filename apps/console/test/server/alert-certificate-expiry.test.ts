import { randomUUID } from "node:crypto";
import { schema } from "@edgeweir/db";
import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { sweepAlerts } from "../../src/server/services/alerts";
import { createTestContext } from "./helpers";

describe("certificate expiry alerts", async () => {
  const { ctx, client } = await createTestContext();
  afterAll(() => client.close());

  it("raises and resolves each bound certificate independently for each enabled site", async () => {
    const now = Date.parse("2026-10-02T12:00:00Z");
    const renewedUntil = new Date(now + 90 * 86400_000);
    const primary = randomUUID();
    const renewable = randomUUID();
    const shared = randomUUID();
    await ctx.db.insert(schema.certificate).values([
      { id: primary, name: "Valid primary", source: "upload", notAfter: renewedUntil },
      { id: renewable, name: "Renewable", source: "upload", notAfter: new Date(now + 3600_000) },
      { id: shared, name: "Shared", source: "upload", notAfter: new Date(now + 72 * 3600_000) },
    ]);

    const clusterId = randomUUID();
    await ctx.db.insert(schema.cluster).values({ id: clusterId, name: "certificates" });
    const multi = randomUUID();
    const single = randomUUID();
    const disabled = randomUUID();
    const sites = [
      { id: multi, certificateId: primary },
      { id: single, certificateId: shared },
      { id: disabled, certificateId: primary, enabled: false },
    ];
    await ctx.db
      .insert(schema.site)
      .values(sites.map((site) => ({ ...site, clusterId, name: site.id, cnamePrefix: site.id })));
    await ctx.db
      .insert(schema.siteDomain)
      .values(sites.map(({ id }) => ({ siteId: id, name: `${id}.example.test` })));
    await ctx.db.insert(schema.siteCertificate).values([
      { siteId: multi, certificateId: renewable, position: 1 },
      { siteId: multi, certificateId: shared, position: 2 },
      { siteId: single, certificateId: shared, position: 1 },
      { siteId: disabled, certificateId: renewable, position: 1 },
    ]);

    await sweepAlerts(ctx, now);
    await sweepAlerts(ctx, now);
    await ctx.db
      .update(schema.certificate)
      .set({ notAfter: renewedUntil })
      .where(eq(schema.certificate.id, renewable));
    // The shared certificate remains the single site's primary even without a binding row.
    await ctx.db.delete(schema.siteCertificate).where(eq(schema.siteCertificate.siteId, single));
    await sweepAlerts(ctx, now + 60_000);

    const events = await ctx.db
      .select({
        siteId: schema.alertEvent.siteId,
        certificateId: schema.alertEvent.resourceId,
        status: schema.alertEvent.status,
        occurredAt: schema.alertEvent.occurredAt,
      })
      .from(schema.alertEvent)
      .where(eq(schema.alertEvent.kind, "certificate_expiring"));
    const rows = events.map((e) => [e.siteId, e.certificateId, e.status, e.occurredAt.getTime()]);
    expect(rows.sort()).toEqual(
      [
        [multi, renewable, "firing", now],
        [multi, renewable, "resolved", now + 60_000],
        [multi, shared, "firing", now],
        [single, shared, "firing", now],
      ].sort(),
    );
  });
});
