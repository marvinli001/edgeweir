import { createSocket } from "node:dgram";
import { Resolver } from "node:dns/promises";
import { once } from "node:events";
import { networkInterfaces } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import {
  createSecureContext,
  createServer,
  getCACertificates,
  setDefaultCACertificates,
} from "node:tls";
import { create } from "@bufbuild/protobuf";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { schema } from "@edgeweir/db";
import { AccessLogSchema } from "@edgeweir/proto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/server/app";
import { ingestLogs } from "../../src/server/services/access-logs";
import { maintainDiagnostics } from "../../src/server/services/site-diagnostics";
import { type ApiClient, createTestContext, rpcClient, setupPlatform, signIn } from "./helpers";

describe("site diagnostics", async () => {
  const { ctx, client } = await createTestContext();
  const app = createApp(ctx);
  const url = ctx.env.EDGEWEIR_PUBLIC_URL;
  let api: ApiClient;
  let id: string, other: string, clusterId: string;
  const host = "shop.diag.test";
  const nodes = [crypto.randomUUID(), crypto.randomUUID()];
  const address =
    Object.values(networkInterfaces())
      .flat()
      .find((ip) => ip?.family === "IPv4" && !ip.internal)?.address ?? "127.0.0.1";
  const table = schema.siteDiagnostic;
  const sockets = [createSocket("udp4"), createSocket("udp4")] as const;
  const [recursive, authority] = sockets;
  const original = Resolver.prototype.setServers;
  let hang = false;
  beforeAll(async () => {
    await setupPlatform(ctx);
    api = rpcClient(app, url, await signIn(app, url, "admin@example.com"));
    const origins = [{ address: "origin.diag.test" }];
    const site = (
      await api.sites.create({
        name: "shop",
        domains: [host, "*.diag.test", ".deep.diag.test", "~cdn[0-9]+[.]pattern[.]test"],
        origins,
      })
    ).site;
    id = site.id;
    clusterId = site.clusterId;
    other = (await api.sites.create({ name: "other", domains: ["other.diag.test"], origins })).site
      .id;
    await ctx.db
      .insert(schema.node)
      .values(
        nodes.map((node, i) => ({ id: node, clusterId, name: `edge${i}`, lastSeenAt: new Date() })),
      );
    await ctx.db
      .insert(schema.nodeIp)
      .values(nodes.map((nodeId) => ({ nodeId, address, source: "configured" })));
    const revisions = [81, 82].map((revision) => ({
      clusterId,
      revision,
      contentHash: String(revision),
      ir: new Uint8Array(),
    }));
    await ctx.db.insert(schema.configRevision).values(revisions);
    const rollout = {
      enabled: true,
      state: "canary",
      stableRevision: 81,
      candidateRevision: 82,
      windowStartedAt: new Date(),
      canaryNodeIds: nodes.slice(0, 1),
    };
    await ctx.db
      .insert(schema.clusterRollout)
      .values({ clusterId, ...rollout })
      .onConflictDoUpdate({ target: schema.clusterRollout.clusterId, set: rollout });
    await ctx.db.insert(schema.nodeConfigStatus).values(
      nodes.map((nodeId) => ({
        nodeId,
        state: "applied",
        dataPlaneHealthy: true,
        appliedRevision: 81,
        appliedContentHash: "81",
        revisionReceiptVerified: true,
      })),
    );
    // Two local DNS servers. Only the transport addresses are redirected.
    for (const socket of sockets) {
      socket.on("message", (packet, peer) => {
        const end = packet.indexOf(0, 12) + 1;
        const type = packet.readUInt16BE(end);
        const ns = packet.subarray(13, 15).toString() === "ns";
        const ip = ns ? "45.76.1.1" : socket === authority ? address : "45.76.1.2";
        const data =
          type === 2
            ? Buffer.from("\x02ns\x04diag\x04test\0")
            : type === 1
              ? Buffer.from(ip.split(".").map(Number))
              : type === 28 && !ns
                ? Buffer.from("20010db8000000000000000000000001", "hex")
                : null;
        const response = packet.subarray(0, end + 4);
        response.writeUInt16BE(socket === authority ? 0x8500 : 0x8180, 2);
        response.writeUInt16BE(data ? 1 : 0, 6);
        response.writeUInt32BE(0, 8);
        const rr = Buffer.from([192, 12, 0, type, 0, 1, 0, 0, 0, 60, 0, data?.length ?? 0]);
        socket.send(data ? Buffer.concat([response, rr, data]) : response, peer.port, peer.address);
      });
      socket.bind(0, "127.0.0.1");
      await once(socket, "listening");
    }
    const configured = new WeakSet<Resolver>();
    vi.spyOn(Resolver.prototype, "setServers").mockImplementation(function (
      this: Resolver,
      servers,
    ) {
      expect(servers).toEqual(["45.76.1.1"]);
      configured.add(this);
      original.call(this, [`127.0.0.1:${authority.address().port}`]);
    });
    const lookup = Resolver.prototype.resolveCname;
    vi.spyOn(Resolver.prototype, "resolveCname").mockImplementation(function (
      this: Resolver,
      name,
    ) {
      if (!configured.has(this)) {
        original.call(this, [`127.0.0.1:${recursive.address().port}`]);
        configured.add(this);
      }
      return hang ? new Promise<string[]>(() => {}) : lookup.call(this, name);
    });
  });
  beforeEach(async () => {
    hang = false;
    await ctx.db.delete(table);
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    for (const socket of sockets) socket.close();
    await client.close();
  });
  async function finish(run: string) {
    for (let i = 0; i < 150; i++) {
      const result = await api.sites.diagnostic({ id, run });
      if (result.state !== "running") return result;
      await delay(30);
    }
    throw new Error("diagnostic deadline");
  }
  const runFor = async (fields: Partial<Parameters<ApiClient["sites"]["diagnose"]>[0]> = {}) =>
    finish((await api.sites.diagnose({ id, host, ...fields })).run);
  it("01a distinguishes a planned stable revision from a stale canary and preserves the first result", async () => {
    const first = await runFor();
    expect(first.checks.filter((c) => c.name === "node").map((c) => c.reason)).toEqual([
      "OLD_REVISION",
      "STABLE",
    ]);
    await ctx.db
      .update(schema.nodeConfigStatus)
      .set({ appliedRevision: 82, appliedContentHash: "82" })
      .where(eq(schema.nodeConfigStatus.nodeId, nodes[0] ?? ""));
    expect(
      (await runFor()).checks
        .filter((c) => c.name === "node")
        .map((c) => c.reason)
        .sort(),
    ).toEqual(["CANARY", "STABLE"]);
    expect(await finish(first.run)).toEqual(first);
  });
  it("01b keeps DNS drift, AAAA mismatch and a real SNI certificate failure together without sending HTTP", async () => {
    await ctx.db
      .update(schema.nodeConfigStatus)
      .set({ appliedRevision: 82, appliedContentHash: "82" })
      .where(eq(schema.nodeConfigStatus.nodeId, nodes[0] ?? ""));
    const wrong = await ctx.nodeCa.issueServerCertificate(["wrong.diag.test"]);
    const right = await ctx.nodeCa.issueServerCertificate([host]);
    const defaults = getCACertificates();
    let certificate = wrong;
    const server = createServer({
      SNICallback: (name, done) => {
        sni = name;
        done(
          null,
          createSecureContext({ cert: certificate.certificatePem, key: certificate.privateKeyPem }),
        );
      },
    });
    let received = "";
    let bytes = 0,
      sni = "";
    server.on("secureConnection", (s) => {
      s.on("data", (b) => {
        bytes += b.length;
        received += b.toString();
        if (received.includes("\r\n\r\n"))
          s.end("HTTP/1.1 302 Found\r\nLocation: /buy\r\nX-Request-Id: probe-response\r\n\r\n");
      });
    });
    server.listen(0, address);
    await once(server, "listening");
    try {
      const endpoint = server.address();
      if (!endpoint || typeof endpoint === "string") throw new Error("port");
      ctx.env.EDGEWEIR_OUTBOUND_ALLOW_CIDRS = `${address}/32`;
      await ctx.db
        .insert(schema.systemSetting)
        .values({ key: "origin_allow_list", value: { cidrs: [`${address}/32`] } })
        .onConflictDoUpdate({
          target: schema.systemSetting.key,
          set: { value: { cidrs: [`${address}/32`] } },
        });
      const [cert] = await ctx.db
        .insert(schema.certificate)
        .values({ name: "test", source: "upload", chainPem: right.certificatePem })
        .returning();
      await ctx.db
        .update(schema.site)
        .set({ certificateId: cert?.id, httpsPorts: [endpoint.port] })
        .where(eq(schema.site.id, id));
      await ctx.db
        .update(schema.originPool)
        .set({ activeHealthCheck: { enabled: true, path: "/health" } })
        .where(eq(schema.originPool.siteId, id));
      const passive = await runFor();
      expect(sni).toBe("");
      expect(passive.plan.targets).toHaveLength(1);
      const active = await runFor({ mode: "active", confirmRun: passive.run });
      expect(active.state).toBe("failed");
      expect(active.checks.filter((c) => c.state === "failed").map((c) => c.reason)).toEqual(
        expect.arrayContaining(["DNS_MISMATCH", "AAAA", "SAN_MISMATCH", "CERT_NOT_APPLIED"]),
      );
      expect(
        active.checks.some((c) => c.source === "authority" && c.observed.includes("TTL=60")),
      ).toBe(true);
      expect(sni).toBe(host);
      expect(bytes).toBe(0);
      certificate = right;
      setDefaultCACertificates([ctx.nodeCa.certificatePem]);
      const ok = await runFor({ mode: "active", confirmRun: passive.run });
      expect(ok.checks.find((c) => c.reason === "HTTP")?.observed).toMatch(
        /^302 .*probe-response$/,
      );
      expect(received).toContain("HEAD /health HTTP/1.1\r\nHost: shop.diag.test");
      expect(received).not.toMatch(/buy|Cookie|Authorization/);
      ctx.env.EDGEWEIR_OUTBOUND_ALLOW_CIDRS = "";
      sni = "";
      const refused = await runFor({ mode: "active", confirmRun: passive.run });
      expect(refused.checks.some((c) => c.name === "tls" && c.state === "unknown")).toBe(true);
      expect(sni).toBe("");
      await ctx.db
        .update(schema.originPool)
        .set({ activeHealthCheck: { enabled: true, path: "/different" } })
        .where(eq(schema.originPool.siteId, id));
      await expect(runFor({ mode: "active", confirmRun: passive.run })).rejects.toMatchObject({
        code: "DIAGNOSTIC_CHANGED",
      });
    } finally {
      setDefaultCACertificates(defaults);
      server.close();
    }
  });
  it("01c correlates duplicate visitor IDs by internal log reference and does not infer a block from missing data", async () => {
    await ctx.db.update(schema.site).set({ logSampleRate: 10000 }).where(eq(schema.site.id, id));
    const requestId = "diag-double";
    const base = {
      siteId: id,
      host,
      time: timestampFromDate(new Date()),
      requestId,
      clientIp: "192.0.2.1",
      path: "/purchase",
      sampleRate: 10000,
      status: 403,
    };
    await ingestLogs(ctx, { id: nodes[0] ?? "", clusterId }, 1n, [
      create(AccessLogSchema, {
        ...base,
        method: "POST",
        upstreamStatus: 403,
        cacheStatus: "MISS",
      }),
      create(AccessLogSchema, { ...base, method: "GET", blockReason: "rule" }),
    ]);
    const result = await runFor({ requestId });
    const rows = result.checks.filter((c) => c.name === "protection");
    expect(rows.map((c) => c.reason).sort()).toEqual(["EDGE_BLOCK", "ORIGIN_403"]);
    expect(JSON.stringify(result)).not.toMatch(/purchase|192\.0\.2\.1|diag-double/);
    expect(
      (await runFor({ requestRef: rows[0]?.requestRef })).checks.filter(
        (c) => c.name === "protection",
      ),
    ).toEqual([rows[0]]);
    await ctx.db.update(schema.site).set({ logSampleRate: 0 }).where(eq(schema.site.id, id));
    expect((await runFor({ requestId: "absent" })).checks).toContainEqual(
      expect.objectContaining({ name: "protection", reason: "NOT_SAMPLED", state: "unknown" }),
    );
  });
  it("01d rejects cross-site links, serializes, cancels and recovers expired leases without replay", async () => {
    hang = true;
    const { run } = await api.sites.diagnose({ id, host });
    await expect(api.sites.diagnose({ id, host })).rejects.toMatchObject({
      code: "DIAGNOSTIC_BUSY",
    });
    await expect(api.sites.diagnostic({ id: other, run })).rejects.toMatchObject({
      code: "DIAGNOSTIC_NOT_FOUND",
    });
    await expect(api.sites.cancelDiagnostic({ id: other, run })).rejects.toMatchObject({
      code: "DIAGNOSTIC_NOT_FOUND",
    });
    await api.sites.cancelDiagnostic({ id, run });
    expect((await finish(run)).state).toBe("cancelled");
    await ctx.db.update(table).set({ state: "running", createdAt: new Date(Date.now() - 21000) });
    await maintainDiagnostics(ctx);
    expect((await finish(run)).state).toBe("unknown");
    await ctx.db.update(table).set({ expiresAt: new Date(Date.now() - 1) });
    await expect(finish(run)).rejects.toMatchObject({ code: "DIAGNOSTIC_NOT_FOUND" });
  });
  it("bounds DNS timeouts and enforces routing precedence and the rolling limit", async () => {
    hang = true;
    expect((await runFor()).checks.some((c) => c.reason === "TIMEOUT")).toBe(true);
    hang = false;
    await expect(runFor({ host: "other.diag.test" })).rejects.toMatchObject({
      code: "DIAGNOSTIC_NOT_FOUND",
    });
    for (const [name, kind] of [
      ["www.diag.test", "wildcard"],
      ["a.b.deep.diag.test", "suffix"],
      ["cdn1.pattern.test", "regex"],
    ] as const)
      expect((await runFor({ host: name })).checks.some((c) => c.reason === kind)).toBe(true);
    await runFor();
    await expect(runFor()).rejects.toMatchObject({ code: "DIAGNOSTIC_RATE_LIMITED" });
  });
  it("rejects expired previews and rejects secrets and off-site targets before probing", async () => {
    const preview = await runFor();
    await ctx.db.update(table).set({ createdAt: new Date(Date.now() - 61000) });
    await expect(runFor({ mode: "active", confirmRun: preview.run })).rejects.toMatchObject({
      code: "DIAGNOSTIC_CHANGED",
    });
    for (const value of [
      "127.0.0.1",
      "*.diag.test",
      "https://shop.diag.test/path",
      "shop.diag.test:8080",
    ])
      await expect(runFor({ host: value })).rejects.toMatchObject({ code: "DOMAIN_INVALID" });
    const { key } = await api.accessKeys.create({ name: "read-diag", scope: "read" });
    const response = await app.request(`${url}/api/v1/sites/${id}/diagnostics`, {
      method: "POST",
      headers: { "x-api-key": key, "content-type": "application/json" },
      body: JSON.stringify({ host }),
    });
    expect(response.status).toBe(403);
  });
  it("01d serves the public API, revokes a transferred domain even on return", async () => {
    const { key } = await api.accessKeys.create({ name: "diagnostics", scope: "write" });
    const headers = { "x-api-key": key, "content-type": "application/json" };
    const path = `${url}/api/v1/sites/${id}/diagnostics`;
    const response = await app.request(path, {
      method: "POST",
      headers,
      body: JSON.stringify({ host }),
    });
    expect(response.status).toBe(200);
    const { run } = (await response.json()) as { run: string };
    await finish(run);
    const read = () => app.request(`${path}/${run}`, { headers });
    expect((await read()).status).toBe(200);
    const fresh = await app.request(path, {
      method: "POST",
      headers,
      body: JSON.stringify({ host, headers: { cookie: "forbidden" } }),
    });
    expect(fresh.status).toBe(400);
    await ctx.db.delete(schema.siteDomain).where(eq(schema.siteDomain.name, host));
    await ctx.db.insert(schema.siteDomain).values({ siteId: other, name: host });
    expect((await read()).status).toBe(404);
    await ctx.db.delete(schema.siteDomain).where(eq(schema.siteDomain.name, host));
    await ctx.db.insert(schema.siteDomain).values({ siteId: id, name: host });
    expect((await read()).status).toBe(404);
  });
});
