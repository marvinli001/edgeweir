import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { createDatabase, type Database, runMigrations, schema } from "@edgeweir/db";
import { eq } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { siteExtensionStats } from "../../src/server/services/extensions";
import { ingestStatsBatch } from "../../src/server/services/stats";
import { pruneTraffic, rollupTraffic } from "../../src/server/services/stats-rollup";
import { rollupUsage } from "../../src/server/services/usage";
import { createTestDatabase } from "./helpers";

const postgres = process.env.EDGEWEIR_TEST_POSTGRES_URL;
describe(`extension counters on ${postgres ? "PostgreSQL" : "PGlite"}`, () => {
  const clusterId = randomUUID();
  const remote = randomUUID();
  const edge = { id: randomUUID(), clusterId };
  const peer = { id: randomUUID(), clusterId };
  const siteId = randomUUID();
  const other = randomUUID();
  const foreign = randomUUID();
  const now = Date.parse("2026-12-20T09:35:29Z");
  const minute = 60_000;
  const day = 1440 * minute;
  const bucket = (age: number, extCounters: Record<string, number>, site = siteId) => ({
    minute: new Date(now - age),
    siteId: site,
    requests: 1,
    bytesSent: 1,
    bytesReceived: 1,
    cacheHits: 0,
    cacheMisses: 1,
    statusCodes: { "200": 1 },
    extCounters,
  });
  let db: Database;
  let close: () => Promise<void>;
  beforeAll(async () => {
    if (postgres) {
      const name = `ext_stats_${randomUUID().replaceAll("-", "")}`;
      const control = new pg.Pool({ connectionString: postgres });
      await control.query(`create database "${name}"`);
      const url = new URL(postgres);
      url.pathname = `/${name}`;
      const handle = createDatabase(url.toString(), () => {});
      close = async () => {
        await handle.pool.end();
        await control.query(`drop database "${name}"`);
        await control.end();
      };
      await runMigrations(handle.pool);
      db = handle.db;
    } else {
      const test = await createTestDatabase();
      close = () => test.client.close();
      db = test.db;
    }
    await db.insert(schema.cluster).values([
      { id: clusterId, name: "local" },
      { id: remote, name: "remote" },
    ]);
    await db.insert(schema.node).values([
      { ...edge, name: "edge" },
      { ...peer, name: "peer" },
    ]);
    await db.insert(schema.site).values([
      { id: siteId, name: "one", cnamePrefix: "one", clusterId },
      { id: other, name: "two", cnamePrefix: "two", clusterId },
      { id: foreign, name: "three", cnamePrefix: "three", clusterId: remote },
    ]);
  });
  afterAll(() => close?.());

  it("deduplicates sequences, merges late minutes and isolates sites, clusters and IDs", async () => {
    const batch = [
      bucket(minute, { "ext.demo.hit": 2, "ext.demo-x.hit": 99 }),
      bucket(minute, { "ext.demo.hit": 3 }),
      bucket(minute, { "ext.demo.hit": 15 }, other),
      bucket(minute, { "ext.demo.hit": 50 }, foreign),
    ];
    expect(await ingestStatsBatch(db, edge, 1n, batch, now)).toBe(3);
    expect(await ingestStatsBatch(db, edge, 1n, batch, now)).toBe(0);
    await ingestStatsBatch(db, edge, 3n, [bucket(minute, { "ext.demo.hit": 4 })], now);
    expect(await ingestStatsBatch(db, edge, 2n, batch, now)).toBe(0);
    await ingestStatsBatch(db, peer, 1n, [bucket(minute, { "ext.demo.hit": 5 })], now);
    const totals = async (site: string, id = "demo") =>
      (await siteExtensionStats(db, { siteId: site, id, range: "24h" }, now)).totals;
    expect(await totals(siteId)).toEqual({ "ext.demo.hit": 14 });
    expect(await totals(siteId, "demo-x")).toEqual({ "ext.demo-x.hit": 99 });
    expect(await totals(other)).toEqual({ "ext.demo.hit": 15 });
    expect(await totals(foreign)).toEqual({});
  });

  it("uses complete UTC minutes and expires detail without re-counting rollups", async () => {
    const report = (age: number, count: number) => bucket(age, { "ext.clock.tick": count });
    const input = { siteId, id: "clock", range: "7d" } as const;
    const batch = [
      report(7 * day, 1),
      report(7 * day + minute, 2),
      report(day + minute, 4),
      report(day, 8),
      report(0, 16),
      report(-6 * minute, 32),
      report(8 * day, 64),
    ];
    expect(await ingestStatsBatch(db, edge, 4n, batch, now)).toBe(5);
    const week = {
      from: "2026-12-13T09:35:00.000Z",
      to: "2026-12-20T09:35:00.000Z",
      totals: { "ext.clock.tick": 13 },
    };
    expect(await siteExtensionStats(db, input, now)).toEqual(week);
    expect(await siteExtensionStats(db, { ...input, range: "24h" }, now)).toEqual({
      from: "2026-12-19T09:35:00.000Z",
      to: week.to,
      totals: { "ext.clock.tick": 8 },
    });
    await rollupTraffic(db, new Date(now));
    expect(await siteExtensionStats(db, input, now)).toEqual(week);
    const later = new Date(now + 8 * day);
    await rollupTraffic(db, later);
    await rollupUsage(db, later);
    await pruneTraffic(db, later);
    expect(await db.select().from(schema.nodeMinuteStats)).toEqual([]);
    expect(await ingestStatsBatch(db, edge, 5n, batch, later.getTime())).toBe(0);
    expect((await siteExtensionStats(db, input, now)).totals).toEqual({});
  });

  it("rejects invalid keys and counts, saturates sums and bounds stored and returned names", async () => {
    const max = Number.MAX_SAFE_INTEGER;
    const names = Object.fromEntries(
      Array.from({ length: 70 }, (_, i) => [`ext.many.k${99 - i}`, 1]),
    );
    const first = bucket(minute, {
      "ext.demo.faults": max,
      "ext.demo.sum": max,
      "ext.demo.total": max,
      "ext.demo.zero": 0,
      "ext.demo.negative": -1,
      "ext.demo.fraction": 1.5,
      "ext.demo.unsafe": max + 1,
      "ext.demo.extra.dot": 1,
      "ext.demo.Upper": 1,
      "ext.core.reserved": 1,
      "ext.a.bad": 1,
      "ext.demo-.bad": 1,
      "other.demo.bad": 1,
      [`ext.demo.${"a".repeat(33)}`]: 1,
    });
    await ingestStatsBatch(
      db,
      edge,
      6n,
      [first, bucket(minute, { "ext.demo.faults": 1 }), bucket(2 * minute, names)],
      now,
    );
    await ingestStatsBatch(
      db,
      edge,
      7n,
      [
        bucket(minute, { "ext.demo.sum": 1 }),
        bucket(2 * minute, { "ext.many.k10": 2 }),
        bucket(3 * minute, { "ext.demo.total": 1, "ext.many.k99": 3 }),
      ],
      now,
    );
    const rows = await db
      .select()
      .from(schema.nodeMinuteStats)
      .where(eq(schema.nodeMinuteStats.siteId, siteId))
      .orderBy(schema.nodeMinuteStats.minute);
    expect(rows[2]?.extCounters).toEqual({
      "ext.demo.faults": max,
      "ext.demo.sum": max,
      "ext.demo.total": max,
    });
    const kept = { ...Object.fromEntries(Object.entries(names).slice(-63)), "ext.many.k10": 2 };
    expect(rows[1]?.extCounters).toEqual(kept);
    const query = { siteId, range: "7d" } as const;
    expect((await siteExtensionStats(db, { ...query, id: "many" }, now)).totals).toEqual(kept);
    expect((await siteExtensionStats(db, { ...query, id: "demo" }, now)).totals).toEqual(
      rows[2]?.extCounters,
    );
  });
});
