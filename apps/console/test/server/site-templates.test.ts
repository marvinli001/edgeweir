import "reflect-metadata";
import { randomUUID } from "node:crypto";
import {
  AI_CRAWL_SITE_DEFAULTS,
  IMAGE_CONVERT_DEFAULTS,
  SITE_COPY_PARTS,
  type SiteSnapshot,
  STREAM_POLICIES_FEATURE,
  type TemplatePreviewRow,
  type TemplateTarget,
  tlsSettings,
  WAF_CATALOG_VERSION,
  WAF_CATEGORY_FEATURE,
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

const tag: SiteSnapshot = { schemaVersion: 1, parts: { cacheTag: { keepCacheTag: true } } };
const target = (siteId: string): TemplateTarget => ({ siteId, bindings: [] });
function submit(t: TemplateTarget, row?: TemplatePreviewRow) {
  if (!row?.ticket) throw new Error(row?.error ?? "missing ticket");
  return { ...t, ticket: row.ticket, confirm: row.ticket.risks };
}
describe("site templates", async () => {
  const { ctx, client } = await createTestContext(
    {},
    {
      seed: {
        upTo: "0103_bored_zaran",
        run: async (db) => {
          await db.exec("insert into cluster (name) values ('before08')");
        },
      },
    },
  );
  const app = createApp(ctx),
    url = ctx.env.EDGEWEIR_PUBLIC_URL;
  let api: ApiClient;
  let cookie: string;
  let clusterId: string;
  let batch: TemplateTarget[];
  const site = async (name: string) =>
    (
      await api.sites.create({
        name,
        domains: [name + ".test"],
        origins: [
          { address: "origin.example.com" },
          { address: "alt.example.com", group: "media" },
        ],
      })
    ).site;
  const post = (key: string, path: string, body: unknown) =>
    app.request(url + "/api/v1/site-templates" + path, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": key },
      body: JSON.stringify(body),
    });
  beforeAll(async () => {
    await setupPlatform(ctx);
    cookie = await signIn(app, url, "admin@example.com");
    api = rpcClient(app, url, cookie);
    expect((await api.clusters.list()).some((c) => c.name === "before08")).toBe(true);
    clusterId = (await api.clusters.create({ name: "batch08" })).id;
    const rows = await ctx.db
      .insert(schema.site)
      .values(
        Array.from({ length: 100 }, (_, i) => ({
          clusterId,
          name: "batch" + i,
          cnamePrefix: "batch" + i,
        })),
      )
      .returning();
    await ctx.db
      .insert(schema.siteDomain)
      .values(rows.map((r) => ({ name: r.name + ".test", siteId: r.id })));
    batch = rows.map((r) => target(r.id));
  });
  afterAll(() => client.close());

  it("08a records immutable versions, archives and never follows an edit", async () => {
    const s = await site("history");
    const lib = api.siteTemplates;
    const v1 = await lib.create({ name: "Web", description: "", snapshot: tag });
    const v2 = await lib.update({
      id: v1.id,
      name: "Web",
      description: "",
      version: 1,
      snapshot: { schemaVersion: 1, parts: {} },
    });
    const v3 = await lib.restoreVersion({ id: v1.id, version: 2, from: 1 });
    expect(v3.versions.map((v) => v.version)).toEqual([3, 2, 1]);
    expect(v3.versions[0]?.digest).toBe(v1.versions[0]?.digest);
    expect(v2.versions[0]?.digest).not.toBe(v1.versions[0]?.digest);
    expect((await api.sites.get({ id: s.id })).cacheSettings.keepCacheTag).toBe(false);
    const source = { library: { id: v1.id, version: 3 }, snapshot: tag };
    const preview = await lib.preview({ ...source, targets: [target(s.id)] });
    await lib.archive({ id: v1.id, version: 3 });
    expect((await lib.get({ id: v1.id })).archived).toBe(true);
    expect(
      (
        await rpcError(
          lib.apply({
            ...source,
            requestId: randomUUID(),
            targets: [submit(target(s.id), preview[0])],
          }),
        )
      ).code,
    ).toBe("TEMPLATE_CONFLICT");
  });

  it("08a/08c exports 16 parts with typed bindings, skips credentials and restores safe lists", async () => {
    const s = await site("source"),
      d = await site("dest");
    const list = await api.ipLists.create({ name: "local_addresses", entries: ["192.0.2.9"] });
    await api.rules.save({
      id: s.id,
      rules: [
        {
          name: "media",
          phase: "origin",
          expression: "true",
          action: { kind: "origin", originGroup: "media" },
          enabled: true,
        },
        {
          name: "block",
          phase: "waf-custom",
          expression: "ip.src in $local_addresses",
          enabled: true,
          action: { kind: "block" },
        },
      ],
    });
    await api.accessControl.update({ id: s.id, siteLists: { blockListIds: [list.id] } });
    await api.sites.update({
      id: s.id,
      cacheRules: [{ pathPrefixes: ["/static/"] }],
      cacheSettings: { cacheKey: { includeHost: false }, keepCacheTag: true },
    });
    await api.https.update({
      id: s.id,
      settings: tlsSettings.parse({ brotli: true, minimumVersion: "1.3" }),
    });
    await api.waf.update({ id: s.id, mode: "detect" });
    await api.protection.update({ id: s.id, passTtlSeconds: 3600 });
    await api.sites.update({ id: s.id, originSettings: { tries: 2 } });
    await api.imageConvert.update({ id: s.id, ...IMAGE_CONVERT_DEFAULTS, enabled: true });
    await api.markdown.update({
      id: s.id,
      enabled: true,
      includePrefixes: ["/docs/"],
      excludePrefixes: [],
    });
    await api.aiCrawl.update({
      id: s.id,
      ...AI_CRAWL_SITE_DEFAULTS,
      crawlers: { gptbot: "block" },
    });
    await api.logs.configure({ siteId: s.id, sampleRate: 500, logQuery: true });
    await api.bulkRedirects.save({ id: s.id, redirects: [{ source: "/old", target: "/new" }] });
    await api.errorPages.update({
      id: s.id,
      pages: [{ status: 404, template: "<h1>Not Found</h1>" }],
      interceptOriginErrors: true,
    });
    const lib = api.siteTemplates;
    const result = await lib.exportSnapshot({ siteId: s.id, parts: [...SITE_COPY_PARTS] });
    expect(result.excluded).toEqual([{ part: "authRules", reason: "credentials" }]);
    expect(Object.keys(result.snapshot.parts)).toHaveLength(16);
    expect(JSON.stringify(result)).not.toContain(list.id);
    expect(JSON.stringify(result)).not.toContain("local_addresses");
    const { snapshot } = result;
    expect((await lib.preview({ snapshot, targets: [target(d.id)] }))[0]?.error).toBe(
      "TEMPLATE_BINDING",
    );
    const resources = await lib.resources({ id: d.id });
    const dest = {
      siteId: d.id,
      bindings: result.slots.map(({ key, kind }) => ({
        key,
        value:
          kind === "ipList"
            ? list.id
            : kind === "originGroup"
              ? (resources.groups[0]?.id ?? "")
              : "current",
      })),
    };
    const original = await lib.exportSnapshot({ siteId: d.id, parts: [...SITE_COPY_PARTS] });
    const [preview] = await lib.preview({ snapshot, targets: [dest] });
    expect(preview?.changes.map((c) => c.part).sort()).toEqual(Object.keys(snapshot.parts).sort());
    const approved = submit(dest, preview);
    expect(approved.confirm).toEqual(expect.arrayContaining(["access", "logs", "host"]));
    expect(
      (
        await rpcError(
          lib.apply({ snapshot, requestId: randomUUID(), targets: [{ ...approved, confirm: [] }] }),
        )
      ).code,
    ).toBe("TEMPLATE_CONFIRM");
    const run = await lib.apply({ snapshot, requestId: randomUUID(), targets: [approved] });
    expect(run.items[0]).toMatchObject({ status: "succeeded" });
    expect(await api.rules.get({ id: d.id })).toHaveLength(2);
    expect((await lib.restore({ id: run.id, siteId: d.id, confirm: true })).items[0]?.status).toBe(
      "restored",
    );
    expect(await api.rules.get({ id: d.id })).toHaveLength(0);
    expect(
      (await lib.exportSnapshot({ siteId: d.id, parts: [...SITE_COPY_PARTS] })).snapshot,
    ).toEqual(original.snapshot);
  });

  it("08b checks cluster capacity again before publication and rolls back only the affected site", async () => {
    const full = (await api.clusters.create({ name: "capacity08" })).id;
    const { site: first } = await api.sites.create({
      clusterId: full,
      domains: ["capacity.test"],
      origins: [{ address: "origin.example.com" }],
    });
    const second = await site("enough");
    const targets = [target(first.id), target(second.id)];
    const preview = await api.siteTemplates.preview({ snapshot: tag, targets });
    const extra = await ctx.db
      .insert(schema.site)
      .values(
        Array.from({ length: 512 }, (_, i) => ({
          clusterId: full,
          name: "cap" + i,
          cnamePrefix: "cap" + i,
        })),
      )
      .returning();
    await ctx.db
      .insert(schema.siteDomain)
      .values(extra.map((s) => ({ siteId: s.id, name: s.name + ".test" })));
    const [blocked] = await api.siteTemplates.preview({
      snapshot: tag,
      targets: [target(first.id)],
    });
    expect(blocked?.error).toBe("CLUSTER_SITE_LIMIT");
    const result = await api.siteTemplates.apply({
      snapshot: tag,
      requestId: randomUUID(),
      targets: targets.map((t, i) => submit(t, preview[i])),
    });
    expect(result.items.find((i) => i.target.siteId === first.id)).toMatchObject({
      status: "failed",
      error: "CLUSTER_SITE_LIMIT",
    });
    expect((await api.sites.get({ id: first.id })).cacheSettings.keepCacheTag).toBe(false);
    expect((await api.sites.get({ id: second.id })).cacheSettings.keepCacheTag).toBe(true);
    await ctx.db.delete(schema.site).where(eq(schema.site.clusterId, full));
  }, 60000);

  it("08a requires HSTS, explicit list clearing and a current certificate", async () => {
    const s = await site("strict08");
    const d = await site("https08");
    const lib = api.siteTemplates;
    const pem = await ctx.nodeCa.issueServerCertificate(["strict08.test", "https08.test"]);
    const cert = await api.certificates.upload({
      name: "template-cert",
      chainPem: pem.certificatePem,
      privateKeyPem: pem.privateKeyPem,
    });
    await api.https.update({
      id: s.id,
      settings: tlsSettings.parse({ certificateId: cert.id, hstsMaxAge: 31536000 }),
    });
    const { snapshot } = await lib.exportSnapshot({ siteId: s.id, parts: ["https", "cacheRules"] });
    expect(JSON.stringify(snapshot)).not.toContain(cert.id);
    const t = { siteId: d.id, bindings: [{ key: "certificate", value: "current" }] };
    expect((await lib.preview({ snapshot, targets: [t] }))[0]?.error).toBe("TEMPLATE_BINDING");
    await api.https.update({ id: d.id, settings: tlsSettings.parse({ certificateId: cert.id }) });
    await api.sites.update({ id: d.id, cacheRules: [{ expression: "true" }] });
    const [preview] = await lib.preview({ snapshot, targets: [t] });
    const approved = submit(t, preview);
    expect([...approved.confirm].sort()).toEqual(["clear", "hsts"]);
    expect(
      (
        await rpcError(
          lib.apply({
            requestId: randomUUID(),
            snapshot,
            targets: [{ ...approved, confirm: ["clear"] }],
          }),
        )
      ).code,
    ).toBe("TEMPLATE_CONFIRM");
    const changed = await lib.apply({ snapshot, requestId: randomUUID(), targets: [approved] });
    expect((await api.sites.get({ id: d.id })).cacheRules).toHaveLength(0);
    await lib.restore({ id: changed.id, siteId: d.id, confirm: true });
    expect((await api.sites.get({ id: d.id })).cacheRules).toHaveLength(1);
    const [fresh] = await lib.preview({ snapshot, targets: [t] });
    await ctx.db
      .update(schema.certificate)
      .set({ notAfter: new Date(0) })
      .where(eq(schema.certificate.id, cert.id));
    const failed = await lib.apply({
      requestId: randomUUID(),
      snapshot,
      targets: [submit(t, fresh)],
    });
    expect(failed.items[0]).toMatchObject({ status: "failed", error: "CERTIFICATE_UNAVAILABLE" });
    expect((await lib.preview({ snapshot, targets: [t] }))[0]?.ticket).toBeNull();
    expect((await api.sites.get({ id: d.id })).cacheRules).toHaveLength(1);
  });

  it("08a counts equal-size list replacements as removals and requires confirmation", async () => {
    const s = await site("replace08");
    await api.bulkRedirects.save({
      id: s.id,
      redirects: [
        { source: "/old", target: "/a" },
        { source: "/keep", target: "/b" },
        { source: "/change", target: "/c" },
      ],
    });
    const snapshot: SiteSnapshot = {
      schemaVersion: 1,
      parts: {
        bulkRedirects: [
          { source: "/keep", target: "/b", statusCode: 301, preserveQuery: false },
          { source: "/new", target: "/a", statusCode: 301, preserveQuery: false },
          { source: "/change", target: "/d", statusCode: 301, preserveQuery: false },
        ],
      },
    };
    const t = target(s.id);
    const [row] = await api.siteTemplates.preview({ snapshot, targets: [t] });
    expect(row?.changes).toMatchObject([{ added: 1, modified: 1, removed: 1 }]);
    expect(row?.ticket?.risks).toContain("clear");
    const refused = await rpcError(
      api.siteTemplates.apply({
        requestId: randomUUID(),
        snapshot,
        targets: [{ ...submit(t, row), confirm: [] }],
      }),
    );
    expect(refused.code).toBe("TEMPLATE_CONFIRM");
  });

  it("08b resumes 100 queued targets after reconnect, rejects drift, retries only one failure", async () => {
    const targets = batch;
    const preview = await api.siteTemplates.preview({ snapshot: tag, targets });
    expect(preview).toHaveLength(100);
    const input = {
      snapshot: tag,
      targets: targets.map((t, i) => submit(t, preview[i])),
      requestId: randomUUID(),
    };
    const started = await api.siteTemplates.start(input);
    const id = started.id;
    const failed = started.items.find((i) => i.status === "queued")?.target.siteId ?? "";
    await ctx.db
      .update(schema.site)
      .set({ updatedAt: new Date(Date.now() + 100) })
      .where(eq(schema.site.id, failed));
    const lib = rpcClient(createApp(ctx), url, cookie).siteTemplates;
    expect((await lib.run({ id })).items.filter((r) => r.status === "queued")).toHaveLength(90);
    const run = await lib.resume({ id });
    expect(run.items.filter((i) => i.status === "succeeded")).toHaveLength(99);
    expect(run.items.filter((i) => i.status === "failed")).toMatchObject([
      { error: "TEMPLATE_CONFLICT" },
    ]);
    expect(new Set(run.items.map((i) => i.revision).filter(Boolean)).size).toBeLessThanOrEqual(10);
    const revision = (await latestRevision(ctx.db, clusterId))?.revision;
    expect(await lib.apply(input)).toEqual(run);
    expect((await latestRevision(ctx.db, clusterId))?.revision).toBe(revision);
    expect((await rpcError(lib.apply({ ...input, targets: input.targets.slice(1) }))).code).toBe(
      "IDEMPOTENCY_KEY_MISMATCH",
    );
    const [fresh] = await lib.preview({ snapshot: tag, targets: [target(failed)] });
    const retry = await lib.retry({ id, target: submit(target(failed), fresh) });
    expect(retry.items.filter((i) => i.attempts === 2)).toMatchObject([
      { status: "succeeded", target: { siteId: failed } },
    ]);
    expect(retry.items.every((i) => i.status === "succeeded")).toBe(true);
    expect(await lib.retry({ id, target: submit(target(failed), fresh) })).toEqual(retry);
  }, 180000);

  it("08b/08c previews 50 + 50 across independent public APIs and checks the request owner", async () => {
    const other = await createTestContext();
    try {
      await setupPlatform(other.ctx);
      const second = createApp(other.ctx);
      const admin = rpcClient(second, url, await signIn(second, url, "admin@example.com"));
      const cluster = (await admin.clusters.list())[0];
      if (!cluster) throw new Error("missing cluster");
      const sites = await other.ctx.db
        .insert(schema.site)
        .values(
          Array.from({ length: 50 }, (_, i) => ({
            clusterId: cluster.id,
            name: "remote" + i,
            cnamePrefix: "remote" + i,
          })),
        )
        .returning();
      await other.ctx.db
        .insert(schema.siteDomain)
        .values(sites.map((r) => ({ siteId: r.id, name: r.name + ".test" })));
      const issued = await admin.accessKeys.create({ name: "second", scope: "write" });
      const key = issued.key;
      const local = (await api.accessKeys.create({ name: "first", scope: "write" })).key;
      const source = await site("portable");
      await api.sites.update({ id: source.id, cacheSettings: { keepCacheTag: true } });
      const exported = await post(local, "/export", { siteId: source.id, parts: ["cacheTag"] });
      expect(exported.status).toBe(200);
      const { snapshot } = (await exported.json()) as { snapshot: SiteSnapshot };
      const localTargets = batch.slice(0, 50);
      const response = await post(local, "/preview", { snapshot, targets: localTargets });
      expect(
        ((await response.json()) as TemplatePreviewRow[]).filter((r) => r.ticket),
      ).toHaveLength(50);
      const remote = (path: string, input: unknown, credential = key) =>
        second.request(url + "/api/v1/site-templates" + path, {
          method: "POST",
          headers: { "content-type": "application/json", "x-api-key": credential },
          body: JSON.stringify(input),
        });
      const targets = sites.map((s) => target(s.id));
      const preview = (await (
        await remote("/preview", { snapshot, targets })
      ).json()) as TemplatePreviewRow[];
      expect(preview.filter((r) => r.ticket)).toHaveLength(50);
      const input = {
        requestId: randomUUID(),
        snapshot,
        targets: targets.map((t, i) => submit(t, preview[i])),
      };
      const ro = (await admin.accessKeys.create({ name: "readonly", scope: "read" })).key;
      expect((await remote("/apply", input, ro)).status).toBe(403);
      const wrong = (await admin.accessKeys.create({ name: "wrong", scope: "write" })).key;
      expect((await remote("/apply", input, wrong)).status).toBe(409);
      const applied = await remote("/apply", input);
      expect(applied.status).toBe(200);
      const run = (await applied.json()) as { id: string; items: { status: string }[] };
      expect(run.items.filter((i) => i.status === "succeeded")).toHaveLength(50);
      expect(await (await remote("/apply", input)).json()).toEqual(run);
      await admin.accessKeys.update({
        id: issued.id,
        policyRevision: issued.policyRevision,
        networkPolicy: { mode: "allow", cidrs: ["192.0.2.99/32"] },
      });
      expect((await remote("/apply", input)).status).toBe(401);
      expect(await other.ctx.db.select().from(schema.siteTemplate)).toHaveLength(0);
      expect(await other.ctx.db.select().from(schema.siteTemplateVersion)).toHaveLength(0);
    } finally {
      await other.client.close();
    }
  }, 120000);

  it("08b maps stream hosts and checks the destination catalog and buffering conflicts", async () => {
    const cluster = await api.clusters.create({ name: "streams08" });
    await ctx.db.insert(schema.node).values({
      clusterId: cluster.id,
      name: "policies",
      supportedFeatures: [STREAM_POLICIES_FEATURE, WAF_CATEGORY_FEATURE, "modsecurity-v1"],
    });
    const make = async (host: string) =>
      (
        await api.sites.create({
          clusterId: cluster.id,
          domains: [host],
          origins: [{ address: "origin.test" }],
        })
      ).site;
    const s = await make("chat-source.test");
    const d = await make("chat-target.test");
    const streamPolicies = [
      {
        host: "chat-source.test",
        pathPrefix: "/chat",
        methods: ["POST" as const],
        requestBuffering: true,
        responseBuffering: false,
        bypassCache: true,
        idleTimeoutSeconds: 300,
      },
    ];
    const { previewHash } = await api.sites.previewStreamPolicies({ id: s.id, streamPolicies });
    await api.sites.update({ id: s.id, streamPolicies, streamPreviewHash: previewHash });
    const before = await api.waf.update({ id: s.id, mode: "detect", requestBodyLimit: 1000 });
    await api.waf.update({
      id: s.id,
      expectedUpdatedAt: before.updatedAt,
      categoryPolicy: { catalogVersion: WAF_CATALOG_VERSION, overrides: { xss: "strict" } },
    });
    const lib = api.siteTemplates;
    const { snapshot, slots } = await lib.exportSnapshot({
      siteId: s.id,
      parts: ["waf", "originSettings"],
    });
    expect(JSON.stringify(snapshot)).not.toContain("chat-source.test");
    expect(slots).toEqual([{ key: "domain1.invalid", kind: "domain" }]);
    const host = (await lib.resources({ id: d.id })).domains[0];
    if (!host) throw Error("missing site domain");
    const dest = { siteId: d.id, bindings: [{ key: "domain1.invalid", value: host.id }] };
    const preview = async (snapshot: SiteSnapshot) =>
      (await lib.preview({ snapshot, targets: [dest] }))[0];
    const old = structuredClone(snapshot);
    if (!old.parts.waf?.categoryPolicy) throw Error("missing category policy");
    old.parts.waf.categoryPolicy.catalogVersion = "crs-4.28.0-v1";
    expect((await preview(old))?.error).toBe("WAF_CATALOG_MISMATCH");
    const incompatible = structuredClone(snapshot);
    const policy = incompatible.parts.originSettings?.streamPolicies[0];
    if (!policy) throw Error("missing stream policy");
    policy.requestBuffering = false;
    expect((await preview(incompatible))?.error).toBe("STREAM_POLICY_CONFLICT");
    const result = await lib.apply({
      requestId: randomUUID(),
      snapshot,
      targets: [submit(dest, await preview(snapshot))],
    });
    expect((await api.sites.get({ id: d.id })).streamPolicies?.[0]?.host).toBe("chat-target.test");
    expect((await api.waf.get({ id: d.id })).categoryPolicy?.overrides.xss).toBe("strict");
    expect(
      (await lib.restore({ id: result.id, siteId: d.id, confirm: true })).items[0]?.status,
    ).toBe("restored");
    expect((await api.sites.get({ id: d.id })).streamPolicies).toBeUndefined();
  });

  it("08b denies capabilities missing on an active node", async () => {
    const s = await site("capability");
    const [old] = await ctx.db
      .insert(schema.node)
      .values({ clusterId: s.clusterId, name: "legacy", supportedFeatures: [] })
      .returning();
    try {
      expect(
        (
          await api.siteTemplates.preview({
            snapshot: {
              schemaVersion: 1,
              parts: { markdown: { enabled: true, includePrefixes: [], excludePrefixes: [] } },
            },
            targets: [target(s.id)],
          })
        )[0]?.error,
      ).toBe("NODE_CAPABILITY_REQUIRED");
    } finally {
      await ctx.db.delete(schema.node).where(eq(schema.node.id, old?.id ?? ""));
    }
  });

  it("08c denies unsafe content and read-only writes through the public API", async () => {
    const s = await site("leaks");
    const marker = "marker-secret-not-a-real-key";
    await api.authRules.update({
      id: s.id,
      rules: [{ kind: "url_a", url: { primaryKey: marker } }],
    });
    await api.errorPages.update({
      id: s.id,
      pages: [{ status: 404, template: "<h1>" + marker + "</h1>" }],
      interceptOriginErrors: true,
    });
    await api.bulkRedirects.save({
      id: s.id,
      redirects: [{ source: "/old", target: "/new?token=" + marker }],
    });
    await ctx.db.insert(schema.edgeRule).values({
      siteId: s.id,
      priority: 0,
      name: "header",
      phase: "origin",
      expression: "true",
      action: { kind: "request_header", header: "x-api-key", value: marker },
    });
    const reader = (await api.accessKeys.create({ name: "ro08", scope: "read" })).key;
    const writer = (await api.accessKeys.create({ name: "rw08", scope: "write" })).key;
    const response = await post(reader, "/export", {
      siteId: s.id,
      parts: ["cacheTag", "authRules", "errorPages", "bulkRedirects", "rules"],
    });
    expect(response.status).toBe(200);
    const exported = await response.text();
    expect(exported).not.toContain(marker);
    expect(JSON.parse(exported).excluded).toHaveLength(4);
    const body = { name: "safe", description: "", snapshot: JSON.parse(exported).snapshot };
    expect((await post(reader, "", body)).status).toBe(403);
    expect((await post(writer, "", body)).status).toBe(200);
    const bad = await post(writer, "/preview", {
      snapshot: { schemaVersion: 1, parts: { authRules: [{ secret: marker }] } },
      targets: [target(s.id)],
    });
    expect(bad.status).toBe(400);
    expect(await bad.text()).not.toContain(marker);
    const unknownKey = await post(writer, "", {
      ...body,
      snapshot: { schemaVersion: 1, parts: { [marker]: true } },
    });
    expect(unknownKey.status).toBe(400);
    expect(await unknownKey.text()).not.toContain(marker);
    for (const table of [
      schema.siteTemplate,
      schema.siteTemplateVersion,
      schema.siteTemplateRun,
      schema.siteTemplateItem,
      schema.auditLog,
    ]) {
      expect(JSON.stringify(await ctx.db.select().from(table))).not.toContain(marker);
    }
  });

  it("08d preserves unrelated edits and reports three-way conflicts and protected rules", async () => {
    const a = await site("first"),
      b = await site("second");
    const lib = api.siteTemplates;
    const snapshot: SiteSnapshot = {
      schemaVersion: 1,
      parts: {
        logs: {
          sampleRate: 400,
          logBlocked: false,
          logPeer: false,
          logQuery: false,
          logJa4: false,
        },
      },
    };
    await api.logs.configure({ siteId: b.id, logJa3: true, aggregateJa3: true });
    const targets = [target(a.id), target(b.id)];
    const preview = await lib.preview({ snapshot, targets });
    const run = await lib.apply({
      snapshot,
      requestId: randomUUID(),
      targets: targets.map((t, i) => submit(t, preview[i])),
    });
    const [logs] = await ctx.db.select().from(schema.site).where(eq(schema.site.id, b.id));
    expect(logs).toMatchObject({ logSampleRate: 400, logJa3: true, aggregateJa3: true });
    await api.logs.configure({ siteId: a.id, sampleRate: 800 });
    await api.sites.update({ id: b.id, cacheSettings: { keepCacheTag: true } });
    const restore = (siteId: string) => lib.restore({ id: run.id, siteId, confirm: true });
    const conflict = (await restore(a.id)).items.find((r) => r.target.siteId === a.id);
    expect(conflict?.status).toBe("conflict");
    expect(conflict?.conflicts[0]?.current).toContain("800");
    expect((await restore(b.id)).items.find((r) => r.target.siteId === b.id)?.status).toBe(
      "restored",
    );
    expect((await api.sites.get({ id: b.id })).cacheSettings.keepCacheTag).toBe(true);
    const [row] = await ctx.db.select().from(schema.site).where(eq(schema.site.id, a.id));
    expect(row?.logSampleRate).toBe(800);
    await api.rules.save({
      id: a.id,
      rules: [
        {
          name: "EW-HTTP-v1/managed/x",
          phase: "waf-custom",
          expression: "true",
          action: { kind: "block" },
        },
      ],
    });
    expect(
      (
        await lib.preview({
          snapshot: { schemaVersion: 1, parts: { rules: { rules: [], rulesBodyLimit: 65536 } } },
          targets: [target(a.id)],
        })
      )[0]?.error,
    ).toBe("TEMPLATE_UNSAFE");
  });
});
