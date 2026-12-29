import { schema } from "@edgeweir/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp, MAX_BODY_BYTES } from "../../src/server/app";
import { hashAccessKey } from "../../src/server/services/access-keys";
import { hashServiceAccountKey } from "../../src/server/services/service-accounts";
import {
  type ApiClient,
  createTestContext,
  rpcClient,
  rpcError,
  setupPlatform,
  signIn,
} from "./helpers";

const allow = (...cidrs: string[]) => ({ mode: "allow" as const, cidrs });
const unrestricted = { mode: "unrestricted" as const, cidrs: [] };
const from = "192.0.2.7",
  outside = "198.51.100.3";

describe("per-key source authorization", async () => {
  const { ctx, client } = await createTestContext({ EDGEWEIR_TRUSTED_PROXIES: "10.0.0.0/8" });
  const app = createApp(ctx);
  const other = createApp({ ...ctx });
  const origin = ctx.env.EDGEWEIR_PUBLIC_URL;
  let admin: ApiClient;
  let id: string, site: string;
  beforeAll(async () => {
    await setupPlatform(ctx);
    admin = rpcClient(app, origin, await signIn(app, origin, "admin@example.com"));
    id = (
      await admin.serviceAccounts.create({ name: "deploy", scopes: ["sites:write", "sites:read"] })
    ).id;
    site = (
      await admin.sites.create({
        name: "policy",
        domains: ["policy.test"],
        origins: [{ address: "o.test" }],
      })
    ).site.id;
  });
  afterAll(() => client.close());
  function call(
    key: string,
    remoteAddress: string,
    headers: Record<string, string> = {},
    path = "/me",
    body?: unknown,
    server = app,
    method = "PUT",
  ) {
    return server.request(
      `${origin}/api/v1${path}`,
      {
        method: body === undefined ? "GET" : method,
        headers: { "x-api-key": key, "content-type": "application/json", ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      { incoming: { socket: { remoteAddress } } },
    );
  }
  it("checks both key types before usage accounting, scopes or idempotency and separates sibling keys", async () => {
    const networkPolicy = allow(
      "192.0.2.6/30",
      "2001:db8::1/126",
      "::ffff:203.0.113.5",
      "2001:db8:2::7",
    );
    const access = await admin.accessKeys.create({ name: "access", networkPolicy });
    const service = await admin.serviceAccounts.createKey({ id, networkPolicy });
    const sibling = await admin.serviceAccounts.createKey({ id, networkPolicy: allow(outside) });
    expect((await call(sibling.secret, from)).status).toBe(401);
    expect((await call(sibling.secret, outside)).status).toBe(200);
    for (const [key, keyId] of [
      [access.key, access.id],
      [service.secret, service.key.id],
    ] as const) {
      const usage = async () =>
        keyId === access.id
          ? (await admin.accessKeys.list()).find((k) => k.id === keyId)
          : (await admin.serviceAccounts.list())[0]?.keys.find((k) => k.id === keyId);
      for (const ip of [
        "",
        outside,
        "192.0.2.3",
        "192.0.2.8",
        "2001:db8::4",
        "203.0.113.6",
        "2001:db8:2::8",
      ]) {
        const res = await call(key, ip, { "x-forwarded-for": from, "x-real-ip": from });
        expect(res.status, ip).toBe(401);
        expect(await res.json()).toMatchObject({ code: "UNAUTHORIZED" });
      }
      const large = await call(key, outside, {}, "/sites", "x".repeat(MAX_BODY_BYTES), app, "POST");
      expect(large.status).toBe(413);
      const proxy = "10.0.0.1";
      const badChains: Record<string, string>[] = [
        {},
        { "x-forwarded-for": "bad, 10.0.0.9" },
        { "x-forwarded-for": `${from}, , 10.0.0.9` },
        { "x-forwarded-for": `${from}, ${outside}` },
        { "x-forwarded-for": from, "x-real-ip": outside },
        { "x-forwarded-for": Array(33).fill(from).join(",") },
      ];
      for (const headers of badChains) {
        expect((await call(key, proxy, headers)).status).toBe(401);
      }
      expect((await usage())?.lastUsedAt).toBeNull();
      expect((await usage())?.lastDeniedAt).toBeTruthy();
      const denials = await ctx.db
        .select()
        .from(schema.auditLog)
        .where(eq(schema.auditLog.targetId, keyId));
      expect(
        denials
          .filter((a) => a.action === "key.network_denied")
          .map((a) => a.metadata.reason)
          .sort(),
      ).toEqual(["outside", "unknown_source"]);
      expect(JSON.stringify(denials)).not.toContain(key);
      for (const ip of [
        "192.0.2.4",
        from,
        "::ffff:192.0.2.7",
        "::ffff:c000:207",
        "2001:db8::",
        "2001:db8::3",
        "2001:db8:2::7",
        "203.0.113.5",
      ]) {
        expect((await call(key, ip)).status, ip).toBe(200);
      }
      expect(
        (await call(key, proxy, { "x-forwarded-for": `${outside}, ${from}, 10.1.2.3` })).status,
      ).toBe(200);
      expect((await call(key, proxy, { "x-real-ip": from })).status).toBe(200);
      const put = (ip: string, server = app) =>
        call(
          key,
          ip,
          { "idempotency-key": "policy" },
          `/sites/${site}/enabled`,
          { enabled: false },
          server,
        );
      expect((await put(from)).status).toBe(200);
      expect((await put(from, other)).headers.get("idempotent-replayed")).toBe("true");
      expect((await put("::ffff:192.0.2.7")).headers.get("idempotent-replayed")).toBe("true");
      const different = await put("192.0.2.4");
      expect(different.status).toBe(422);
      expect(different.headers.get("idempotent-replayed")).toBeNull();
      await admin.sites.setEnabled({ id: site, enabled: true });
      if (keyId === access.id)
        await ctx.db
          .update(schema.apikey)
          .set({ lastRequest: null })
          .where(eq(schema.apikey.id, keyId));
      else
        await ctx.db
          .update(schema.serviceAccountKey)
          .set({ lastUsedAt: null })
          .where(eq(schema.serviceAccountKey.id, keyId));
      const denied = await put(outside, other);
      expect(denied.status).toBe(401);
      expect(denied.headers.get("idempotent-replayed")).toBeNull();
      expect((await usage())?.lastUsedAt).toBeNull();
      expect((await admin.sites.get({ id: site })).enabled).toBe(true);
      const change = { policyRevision: 1, networkPolicy: allow(outside) };
      if (keyId === access.id) await admin.accessKeys.update({ id: keyId, ...change });
      else await admin.serviceAccounts.updateKey({ id, keyId, ...change });
      expect((await put(from, other)).status).toBe(401);
      expect((await put(from, createApp(ctx))).status).toBe(401);
      expect((await call(key, outside)).status).toBe(200);
      expect((await put(outside)).status).toBe(422);
      expect((await admin.sites.get({ id: site })).enabled).toBe(true);
      if (keyId === access.id) await admin.accessKeys.revoke({ id: keyId });
      else await admin.serviceAccounts.revokeKey({ id, keyId });
      expect((await put(outside)).status).toBe(401);
    }
    expect(await ctx.db.select().from(schema.idempotencyKey)).toHaveLength(2);
  });
  it("retains policies on copy, restricts management and rejects stale revisions", async () => {
    const access = await admin.accessKeys.create({ name: "legacy" });
    const service = await admin.serviceAccounts.createKey({ id });
    expect(access.networkPolicy).toEqual(unrestricted);
    expect(service.key.networkPolicy).toEqual(unrestricted);
    for (const key of [access.key, service.secret]) expect((await call(key, "")).status).toBe(200);
    const change = { networkPolicy: allow(from), policyRevision: 0 };
    const edit = () => admin.accessKeys.update({ id: access.id, ...change });
    const editService = () =>
      admin.serviceAccounts.updateKey({ id, keyId: service.key.id, ...change });
    for (const update of [edit, editService]) {
      const results = await Promise.allSettled([update(), update()]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(results.find((r) => r.status === "rejected")).toMatchObject({
        reason: { code: "KEY_POLICY_CONFLICT" },
      });
    }
    expect((await admin.accessKeys.update({ id: access.id, name: "changed" })).policyRevision).toBe(
      1,
    );
    const stale = admin.serviceAccounts.updateKey({
      id,
      keyId: service.key.id.toUpperCase(),
      ...change,
    });
    expect((await rpcError(stale)).code).toBe("KEY_POLICY_CONFLICT");
    const copy = await admin.accessKeys.create({ name: "copy", inheritFromKeyId: access.id });
    const rotated = await admin.serviceAccounts.createKey({ id, inheritFromKeyId: service.key.id });
    for (const key of [copy.key, rotated.secret]) {
      expect((await call(key, from)).status).toBe(200);
      expect((await call(key, outside)).status).toBe(401);
    }
    const issued = await call(
      access.key,
      from,
      {},
      `/service-accounts/${id}/keys`,
      {},
      app,
      "POST",
    );
    expect(issued.status).toBe(403);
    const clear = { policyRevision: 1, networkPolicy: unrestricted };
    for (const path of [
      `/access-keys/${access.id}`,
      `/service-accounts/${id}/keys/${service.key.id}`,
    ]) {
      for (const key of [access.key, service.secret])
        expect((await call(key, from, {}, path, clear, app, "PATCH")).status).toBe(403);
    }
    for (const path of ["/access-keys", "/service-accounts"]) {
      const res = await call(access.key, from, {}, path);
      expect(res.status).toBe(200);
      expect(await res.text()).not.toContain("networkPolicy");
    }
    expect(
      (await rpcError(admin.serviceAccounts.updateKey({ id, keyId: service.key.id, ...change })))
        .code,
    ).toBe("KEY_POLICY_CONFLICT");
    expect(
      await ctx.db
        .select()
        .from(schema.apikey)
        .where(eq(schema.apikey.key, hashAccessKey(access.key))),
    ).toHaveLength(0);
    expect(
      await ctx.db
        .select()
        .from(schema.serviceAccountKey)
        .where(eq(schema.serviceAccountKey.keyHash, hashServiceAccountKey(service.secret))),
    ).toHaveLength(0);
    await admin.accessKeys.update({ id: access.id, ...clear });
    await admin.serviceAccounts.updateKey({ id, keyId: service.key.id, ...clear });
    for (const key of [access.key, service.secret])
      expect((await call(key, outside)).status).toBe(200);
    await ctx.db.delete(schema.keyNetworkPolicy).where(eq(schema.keyNetworkPolicy.keyId, copy.id));
    expect((await call(copy.key, from)).status).toBe(401);
  });
});
