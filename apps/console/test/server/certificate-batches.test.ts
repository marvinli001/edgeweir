import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { schema } from "@edgeweir/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/server/app";
import { sweepBatches } from "../../src/server/services/certificate-batches";
import { withLease } from "../../src/server/services/dns-lease";
import {
  type ApiClient,
  createTestContext,
  rpcClient,
  rpcError,
  setupPlatform,
  signIn,
} from "./helpers";

describe("certificate batches", async () => {
  const dir = mkdtempSync(join(tmpdir(), "batch-"));
  const bin = join(dir, "certd");
  writeFileSync(
    bin,
    `#!/usr/bin/env node
 const fs=require("node:fs");
 const rl=require("node:readline").createInterface({input:process.stdin});
 const reply=v=>console.log(JSON.stringify(v));
 rl.once("line",line=>{
 const {command,params}=JSON.parse(line);
 if(command==="dns.test"){reply({ok:true,result:{records:1}});return process.stdout.write("",()=>process.exit(0))}
 if(command==="registered-domains"){reply({ok:true,result:Object.fromEntries(params.map(n=>[n,"batch.test"]))});return process.stdout.write("",()=>process.exit(0))}
 fs.appendFileSync(__dirname+"/calls","x");
 const name=params.domains[0];
 if(name==="rotate.batch.test"){reply({ok:true,result:JSON.parse(fs.readFileSync(__dirname+"/material","utf8"))});return process.stdout.write("",()=>process.exit(0))}
 if(name.startsWith("lost")){reply({event:"order.intent"});rl.once("line",()=>process.exit(1));return}
 reply({ok:false,code:name.startsWith("rate")?"acme_rate_limited":"acme_caa",retryAfter:120});
 process.stdout.write("",()=>process.exit(1));
 });
`,
    { mode: 0o700 },
  );
  const { ctx, client } = await createTestContext({ EDGEWEIR_CERTD_BIN: bin });
  ctx.resolver = {
    resolve4: async () => ["203.0.113.10"],
    resolve6: async () => [],
    resolveCaa: async () => [],
  };
  const app = createApp(ctx),
    origin = ctx.env.EDGEWEIR_PUBLIC_URL;
  let api: ApiClient,
    siteId = "";
  const domains = [
    "reuse.batch.test",
    "lost.batch.test",
    "rate.batch.test",
    "fail.batch.test",
    "xn--bcher-kva.batch.test",
    "*.batch.test",
    "batch.test",
  ];
  const form = (names: string[]) => ({
    siteId,
    email: "ops@example.com",
    items: names.map((name, index) => ({ name, line: index + 1 })),
  });
  beforeAll(async () => {
    await setupPlatform(ctx);
    api = rpcClient(app, origin, await signIn(app, origin, "admin@example.com"));
    const clusterId = (await api.clusters.list())[0]?.id ?? "";
    siteId = (
      await api.sites.create({
        name: "batch",
        domains,
        origins: [{ address: "origin.example.com" }],
      })
    ).site.id;
    const [node] = await ctx.db
      .insert(schema.node)
      .values({
        clusterId,
        nodeGroupId: (await api.nodeGroups.list({ clusterId }))[0]?.id ?? "",
        name: "batch-node",
        lastSeenAt: new Date(),
        supportedFeatures: ["tls-v1", "http01-v1"],
      })
      .returning();
    await ctx.db
      .insert(schema.nodeIp)
      .values({ nodeId: node?.id ?? "", address: "203.0.113.10", source: "configured" });
    const material = await ctx.nodeCa.issueServerCertificate(["reuse.batch.test"]);
    await api.certificates.upload({
      name: "reuse",
      chainPem: material.certificatePem,
      privateKeyPem: material.privateKeyPem,
    });
  });
  afterAll(async () => {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  });
  it("accounts for every input line without placing an order", async () => {
    const names = [
      ...domains,
      "BÜCHER.batch.test",
      "http://wrong.test",
      "outside.test",
      ...Array.from({ length: 490 }, (_, j) => `n${j}.outside.test`),
    ];
    const preview = await api.certificateBatches.preview({ ...form(names), bind: true });
    expect(preview.groups).toHaveLength(500);
    expect(preview.groups.flatMap((g) => g.reasons)).toEqual(
      expect.arrayContaining(["ownership", "wildcard", "capacity", "invalid", "duplicate"]),
    );
    expect(preview.groups[0]?.certificateId).toBeTruthy();
    expect(await api.certificates.list()).toHaveLength(1);
    const san = await api.certificateBatches.preview({
      ...form(domains.slice(0, 4)),
      grouping: "siteSan",
    });
    expect(san.newOrders).toBe(1);
    expect(san.groups[0]?.names).toHaveLength(4);
    const manual = await api.certificateBatches.preview({
      ...form([]),
      grouping: "manual",
      items: domains.slice(0, 4).map((name, j) => ({ line: j + 1, name, group: String(j % 2) })),
    });
    expect(manual.groups.map((g) => g.lines)).toEqual([
      [1, 3],
      [2, 4],
    ]);
    expect(manual.newOrders).toBe(2);
  });
  it("deduplicates submissions and fences lost orders across workers", async () => {
    const input = form(["lost.batch.test", "fail.batch.test"]);
    const { revision } = await api.certificateBatches.preview(input);
    const request = { ...input, revision, idempotencyKey: randomUUID() };
    const { id } = await api.certificateBatches.create(request);
    expect((await api.certificateBatches.create(request)).id).toBe(id);
    expect((await rpcError(api.certificateBatches.create({ ...request, bind: true }))).code).toBe(
      "CERTIFICATE_BATCH_CONFLICT",
    );
    await Promise.all([sweepBatches(ctx), sweepBatches(ctx)]);
    const { items } = await api.certificateBatches.get({ id });
    expect(items.map((x) => x.status)).toEqual(["unknown", "failed"]);
    const retry = (index: number) =>
      api.certificateBatches.retry({ id, itemIds: [items[index]?.id ?? ""] });
    expect((await rpcError(retry(0))).code).toBe("CERTIFICATE_BATCH_CONFLICT");
    await retry(1);
    await sweepBatches(ctx);
    expect(readFileSync(join(dir, "calls"), "utf8")).toBe("xxx");
    await api.certificateBatches.cancel({ id });
    expect((await api.certificateBatches.get({ id, offset: 1, limit: 1 })).items[0]?.status).toBe(
      "cancelled",
    );
    expect((await api.certificateBatches.export({ id })).csv).not.toContain("PRIVATE");
  });
  it("applies Retry-After to subsequent orders of the account even after cancellation", async () => {
    writeFileSync(join(dir, "calls"), "");
    const input = { ...form(["rate.batch.test"]), email: "limited@example.com" };
    const { revision } = await api.certificateBatches.preview(input);
    const { id } = await api.certificateBatches.create({
      ...input,
      revision,
      idempotencyKey: randomUUID(),
    });
    await Promise.all([sweepBatches(ctx), sweepBatches(ctx)]);
    const [limited] = (await api.certificateBatches.get({ id })).items;
    expect(limited?.status).toBe("limited");
    expect(Date.parse(limited?.retryAt ?? "")).toBeGreaterThan(Date.now() + 110000);
    const calls = readFileSync(join(dir, "calls"), "utf8");
    expect(calls).toBe("x");
    await api.certificateBatches.cancel({ id });
    const next = { ...form(["batch.test"]), email: input.email };
    const plan = await api.certificateBatches.preview(next);
    expect(plan.groups[0]?.retryAt).toBe(limited?.retryAt);
    const later = await api.certificateBatches.create({
      ...next,
      revision: plan.revision,
      idempotencyKey: randomUUID(),
    });
    await sweepBatches(ctx);
    expect((await api.certificateBatches.get({ id: later.id })).items[0]).toMatchObject({
      status: "limited",
      attempts: 0,
    });
    expect(readFileSync(join(dir, "calls"), "utf8")).toBe(calls);
    await api.certificateBatches.cancel({ id: later.id });
  });
  it("does not charge a busy DNS credential or consume a retry", async () => {
    const credential = await api.dnsCredentials.create({
      name: "batch",
      provider: "cloudflare",
      zone: "batch.test",
      credentials: { api_token: randomUUID() },
    });
    const input = {
      ...form(["*.batch.test"]),
      challenge: "dns01" as const,
      dnsCredentialId: credential.id,
    };
    const { revision } = await api.certificateBatches.preview(input);
    const { id } = await api.certificateBatches.create({
      ...input,
      revision,
      idempotencyKey: randomUUID(),
    });
    const ledger = () => ctx.db.select().from(schema.certificateBudget);
    const before = await ledger();
    const lease = await withLease(ctx.db, `credential:${credential.id}`, 60, () =>
      sweepBatches(ctx),
    );
    expect(lease.ran).toBe(true);
    expect(await ledger()).toEqual(before);
    const renewalId = randomUUID();
    await ctx.db.insert(schema.certificate).values({
      id: renewalId,
      name: "existing",
      names: ["renew.batch.test"],
      source: "acme",
      status: "ready",
      chainPem: (await ctx.nodeCa.issueServerCertificate(["renew.batch.test"])).certificatePem,
      autoRenew: true,
      renewAt: new Date(0),
      acme: { challenge: "dns01", dnsCredentialId: credential.id },
    });
    await sweepBatches(ctx);
    expect(await ledger()).toEqual(before);
    await ctx.db.delete(schema.certificate).where(eq(schema.certificate.id, renewalId));
    expect((await api.certificateBatches.get({ id })).items[0]).toMatchObject({
      status: "queued",
      attempts: 0,
    });
    await api.certificateBatches.cancel({ id });
  });
  it("retries only binding, keeps the previous certificate and waits for delivery", async () => {
    const name = "rotate.batch.test";
    const site = (
      await api.sites.create({
        name: "rotation",
        domains: [name],
        origins: [{ address: "origin.example.com" }],
      })
    ).site;
    const before = await ctx.nodeCa.issueServerCertificate([name]);
    const old = await api.certificates.upload({
      name: "old",
      chainPem: before.certificatePem,
      privateKeyPem: before.privateKeyPem,
    });
    const original = await api.https.get({ id: site.id });
    await api.https.update({ id: site.id, settings: { ...original, certificateId: old.id } });
    const input = { ...form([name]), siteId: site.id, bind: true, replaceIds: [old.id] };
    const { revision } = await api.certificateBatches.preview(input);
    const { id } = await api.certificateBatches.create({
      ...input,
      revision,
      idempotencyKey: randomUUID(),
    });
    const material = await ctx.nodeCa.issueServerCertificate([name]);
    writeFileSync(
      join(dir, "material"),
      JSON.stringify({ chainPem: material.certificatePem, privateKeyPem: material.privateKeyPem }),
      { mode: 0o600 },
    );
    await api.https.update({ id: site.id, settings: original });
    await sweepBatches(ctx);
    const [row] = (await api.certificateBatches.get({ id })).items;
    if (!row) throw new Error("missing item");
    expect(row.status).toBe("bindingFailed");
    const calls = readFileSync(join(dir, "calls"), "utf8");
    await api.https.update({ id: site.id, settings: { ...original, certificateId: old.id } });
    await api.certificateBatches.retry({ id, itemIds: [row.id] });
    await sweepBatches(ctx);
    expect((await api.https.get({ id: site.id })).certificateId).toBe(row.certificateId);
    expect((await api.certificateBatches.get({ id })).items[0]).toMatchObject({
      status: "deploying",
      confirmed: 0,
      attempts: 1,
    });
    expect((await rpcError(api.certificates.delete({ id: old.id }))).code).toBe("CERTIFICATE_BUSY");
    expect(readFileSync(join(dir, "calls"), "utf8")).toBe(calls);
  });
  it("stops when the site no longer owns a name", async () => {
    const input = form(["batch.test"]);
    const { revision } = await api.certificateBatches.preview(input);
    const { id } = await api.certificateBatches.create({
      ...input,
      revision,
      idempotencyKey: randomUUID(),
    });
    await ctx.db.delete(schema.siteDomain).where(eq(schema.siteDomain.name, "batch.test"));
    await sweepBatches(ctx);
    expect((await api.certificateBatches.get({ id })).items[0]?.status).toBe("cancelled");
  });
});
