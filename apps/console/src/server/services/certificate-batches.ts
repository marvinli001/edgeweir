import { createHash, randomUUID, X509Certificate } from "node:crypto";
import { connect } from "node:tls";
import {
  type BatchCreate,
  type BatchInput,
  type BatchItem,
  type BatchPreview,
  certificateUnloadable,
  EAB_REQUIRED_CAS,
  MAX_SITE_CERTIFICATES,
  siteCertificateIds,
  tlsSettings,
} from "@edgeweir/contract";
import { schema } from "@edgeweir/db";
import { and, asc, desc, eq, gt, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import { certificateName, namesCover, uncoveredDomains } from "../lib/certificate-names";
import type { AppContext } from "../lib/context";
import { caaPermits, defaultResolver } from "../lib/dns-check";
import { fail } from "../lib/errors";
import { normalizeSiteDomain } from "../lib/idna";
import { lockCertificateOrders } from "../lib/locks";
import { isOnline } from "../lib/node-online";
import { namesHosts } from "../lib/site-domains";
import { caaIssuers, defaultAcmeCa, issuanceDirectory } from "./acme-directory";
import { type Actor, recordAudit, systemActor } from "./audit";
import { issueNow, renewalWaiting, runCertd, withIssuanceLease } from "./certificate-worker";
import {
  additionalCertificateIds,
  outsideZone,
  testDnsCredential,
  writeHttps,
} from "./certificates";
import { withLease } from "./dns-lease";
import { http01Pointing, http01Readiness } from "./http01-check";
import { nodeIpRows, schedulingAddressesOf } from "./node-addresses";
import type { Executor, Tx } from "./revisions";
import { stableJson } from "./site-copy";
import { portsOf } from "./site-ports";

const {
  certificateBatch: b,
  certificateBatchItem: i,
  certificate: c,
  certificateBudget: budget,
} = schema;
type Batch = typeof b.$inferSelect;
type Item = typeof i.$inferSelect;
type Context = { app: AppContext; actor: Actor };
type Group = BatchPreview["groups"][number];
const owner = (actor: Actor) => `${actor.type}/${actor.keyId ?? actor.id}`;
const hash = (v: unknown) => createHash("sha256").update(stableJson(v)).digest("hex");
function conflict(): never {
  return fail("CERTIFICATE_BATCH_CONFLICT", "preview or batch state changed");
}
const hour = 3600000;
const active = ["issuing", "validating", "propagating", "finalizing"];
async function siteState(db: Executor, siteId: string, writing = false) {
  const query = db.select().from(schema.site).where(eq(schema.site.id, siteId));
  const [site] = await (writing ? query.for("update") : query);
  if (!site) fail("SITE_NOT_FOUND", "site not found");
  const domains = (
    await db.select().from(schema.siteDomain).where(eq(schema.siteDomain.siteId, siteId))
  ).filter(namesHosts);
  const ids = siteCertificateIds({
    certificateId: site.certificateId,
    additionalCertificateIds: await additionalCertificateIds(db, siteId),
  });
  return { site, domains, ids };
}

function groupNames(input: BatchInput, allowed: Set<string>) {
  const groups = new Map<string, Group>(),
    seen = new Set<string>();
  for (const [index, item] of input.items.entries()) {
    const raw = item.name.trim();
    const d = /[\p{Cc}\p{Cf}。．｡]/u.test(item.name) ? null : normalizeSiteDomain(raw);
    const name = d && namesHosts(d) ? certificateName(d) : "";
    const reason = !name
      ? "invalid"
      : !allowed.has(name)
        ? "ownership"
        : seen.has(name)
          ? "duplicate"
          : input.grouping === "manual" && !/^[a-zA-Z0-9_-]{1,64}$/.test(item.group ?? "")
            ? "group"
            : "";
    const key =
      reason || input.grouping === "perDomain"
        ? `#${index}`
        : input.grouping === "siteSan"
          ? "all"
          : (item.group as string);
    const group: Group = groups.get(key) ?? {
      lines: [],
      names: [],
      action: reason ? "blocked" : "issue",
      reasons: reason ? [reason] : [],
      certificateId: null,
      retryAt: null,
    };
    group.lines.push(item.line);
    if (name) group.names.push(name);
    if (!reason) seen.add(name);
    groups.set(key, group);
  }
  return [...groups.values()];
}

// A CA rejection holds the account across batches, even if the caller cancels the item.
const cooldownKey = (account: string) => `acme-retry-after:${account}`;
async function accountCooldown(db: Executor, account: string) {
  const [hold] = await db
    .select({ until: schema.dnsLease.until })
    .from(schema.dnsLease)
    .where(
      and(eq(schema.dnsLease.key, cooldownKey(account)), gt(schema.dnsLease.until, new Date())),
    );
  return hold?.until.getTime() ?? 0;
}

type Charge = { keys: string[]; createdAt: Date };
const recent = (db: Executor) =>
  db
    .select()
    .from(budget)
    .where(gt(budget.createdAt, new Date(Date.now() - 168 * hour)))
    .orderBy(asc(budget.createdAt));
function quota(
  app: AppContext,
  charges: Charge[],
  names: string[],
  directory: string,
  account: string,
  registered: Record<string, string>,
  cooldown: number,
) {
  const limits: [string, number, number][] = [
    ["all", app.env.EDGEWEIR_CERTIFICATE_BATCH_LIMIT, 3],
    [`ca/${directory}`, 180, 3],
    [`account/${account}`, 150, 3],
    [`set/${hash([...names].sort())}`, 5, 168],
  ];
  for (const domain of new Set(names.map((n) => registered[n])))
    limits.push([`domain/${domain}`, 50, 168]);
  for (const name of names) limits.push([`failure/${account}/${name}`, 5, 1]);
  let wait = cooldown;
  for (const [key, count, hours] of limits) {
    const used = charges.filter(
      (entry) => entry.keys.includes(key) && entry.createdAt.getTime() + hours * hour > Date.now(),
    );
    if (!count) wait = Math.max(wait, Date.now() + hour);
    else if (used.length >= count)
      wait = Math.max(
        wait,
        (used[used.length - count] as Charge).createdAt.getTime() + hours * hour,
      );
  }
  return {
    keys: limits.map(([key]) => key).filter((key) => !key.startsWith("failure/")),
    retryAt: wait ? new Date(wait) : null,
  };
}

async function inspect({ app, actor }: Context, input: BatchInput) {
  const { ids, domains, site } = await siteState(app.db, input.siteId);
  const groups = groupNames(input, new Set(domains.map(certificateName)));
  const names = groups.filter((g) => g.action === "issue").flatMap((g) => g.names);
  const ca = input.ca ?? (await defaultAcmeCa(app));
  const directory = await issuanceDirectory(app, ca);
  const issuers = await caaIssuers(app, ca);
  const account = input.accountId
    ? (
        await app.db
          .select()
          .from(schema.acmeAccount)
          .where(eq(schema.acmeAccount.id, input.accountId))
      )[0]
    : undefined;
  const accountKey = hash([
    directory?.url,
    input.email,
    account?.eabKid ?? directory?.eab?.kid ?? "",
  ]);
  const accountBad = input.accountId
    ? !account || account.directoryUrl !== directory?.url || account.email !== input.email
    : EAB_REQUIRED_CAS.includes(ca);
  const http = input.challenge === "http01";
  const credential =
    !http && input.dnsCredentialId
      ? (
          await app.db
            .select()
            .from(schema.dnsCredential)
            .where(eq(schema.dnsCredential.id, input.dnsCredentialId))
        )[0]
      : undefined;
  const dnsOk = credential
    ? await testDnsCredential(app, { id: credential.id }).then(
        () => true,
        () => false,
      )
    : false;
  const exact = names.filter((n) => !n.startsWith("*."));
  const { offline, lacking } = await http01Readiness(app.db, http ? exact : []);
  const pointing = http ? await http01Pointing(app, app.db, exact) : new Map();
  const resolver = app.resolver ?? defaultResolver();
  const caa = new Map<string, string>();
  if (issuers)
    for (let start = 0; start < names.length; start += 20)
      await Promise.all(
        names
          .slice(start, start + 20)
          .map(async (name) =>
            caa.set(name, await caaPermits(resolver, name, issuers, http ? "http-01" : "dns-01")),
          ),
      );
  const registered = names.length
    ? await runCertd<Record<string, string>>(app, "registered-domains", names)
    : {};
  const charges: Charge[] = await recent(app.db);
  const cooldown = await accountCooldown(app.db, accountKey);
  const rows = await app.db
    .select({
      id: c.id,
      names: c.names,
      status: c.status,
      chain: c.chainPem,
      notAfter: c.notAfter,
      lastError: c.lastError,
      order: sql<boolean>`${c.orderUncertain} or ${c.orderEnvelope} <> '' or ${c.batchItemId} is not null`,
    })
    .from(c)
    .orderBy(asc(c.id));
  const keep = ids.filter((id) => !input.replaceIds.includes(id));
  const slots = new Set(keep);
  const coverage = rows
    .filter((r) => keep.includes(r.id) && r.chain && r.notAfter && r.notAfter > new Date())
    .map((r) => r.names);
  for (const g of groups) {
    if (g.action === "blocked") continue;
    if (
      rows.some(
        (r) =>
          (r.order || r.status === "pending" || r.status === "issuing") &&
          r.names.some((n) => g.names.includes(n)),
      )
    )
      g.reasons.push("busy");
    const hosts = domains.filter((d) => g.names.includes(certificateName(d)));
    if (g.names.length > 100) g.reasons.push("size");
    if (http && g.names.some((n) => n.startsWith("*."))) g.reasons.push("wildcard");
    if (g.names.some((n) => !registered[n])) g.reasons.push("suffix");
    const reuse = rows
      .filter(
        (r) =>
          !input.replaceIds.includes(r.id) &&
          (!input.reuseIds || input.reuseIds.includes(r.id)) &&
          r.status === "ready" &&
          r.notAfter &&
          r.notAfter.getTime() > Date.now() + 30 * 24 * hour &&
          r.chain &&
          !certificateUnloadable(r) &&
          !uncoveredDomains(r.chain, hosts).length &&
          new X509Certificate(r.chain).publicKey.asymmetricKeyType ===
            (input.keyType === "rsa2048" ? "rsa" : "ec"),
      )
      .sort((a, b) => Number(keep.includes(b.id)) - Number(keep.includes(a.id)))[0];
    if (reuse) {
      g.certificateId = reuse.id;
      g.action = keep.includes(reuse.id) ? "satisfied" : "reuse";
    } else {
      if (!directory || accountBad) g.reasons.push("account");
      if (http) {
        if (offline.length || lacking.length || !portsOf(site).http.includes(80) || !site.enabled)
          g.reasons.push("http01");
        if (g.names.some((n) => pointing.get(n) !== "ok")) g.reasons.push("dns");
      } else if (!credential || !dnsOk || g.names.some((n) => outsideZone(n, credential.zone)))
        g.reasons.push("credential");
      if (issuers && g.names.some((n) => caa.get(n) !== "allowed")) g.reasons.push("caa");
      if (input.replaceIds.length) g.action = "replace";
    }
    if (input.bind) {
      slots.add(g.certificateId ?? `new/${slots.size}`);
      if (slots.size > MAX_SITE_CERTIFICATES) g.reasons.push("capacity");
      if (input.replaceIds.some((id) => !ids.includes(id))) g.reasons.push("stale");
    }
    if (g.reasons.length) g.action = "blocked";
    else {
      coverage.push(g.names);
      if (!g.certificateId) {
        const q = quota(
          app,
          charges,
          g.names,
          directory?.url ?? "",
          accountKey,
          registered,
          cooldown,
        );
        g.retryAt = q.retryAt?.toISOString() ?? null;
        if (!q.retryAt) charges.push({ keys: q.keys, createdAt: new Date() });
      }
    }
  }
  if (input.bind && domains.some((domain) => !coverage.some((set) => namesCover(set, domain))))
    for (const g of groups)
      if (g.action !== "blocked") {
        g.action = "blocked";
        g.reasons.push("coverage");
      }
  const revision = hash([
    owner(actor),
    input,
    ids,
    domains.map((d) => d.id).sort(),
    directory?.url,
    accountKey,
    groups.map(({ retryAt: _, ...g }) => g),
  ]);
  const result: BatchPreview = {
    revision,
    groups,
    newOrders: groups.filter((g) => g.action === "issue" || g.action === "replace").length,
    slots: slots.size,
    ca,
    challenge: input.challenge,
    caaChecked: !!issuers,
  };
  return { result, ids, accountKey, directory: directory?.url, registered };
}
export async function previewBatch(ctx: Context, input: BatchInput) {
  return (await inspect(ctx, input)).result;
}
const header = (row: Batch) => ({
  id: row.id,
  siteId: row.siteId,
  createdAt: row.createdAt.toISOString(),
  grouping: row.grouping,
  bind: row.bind,
  supervised: row.supervised,
  total: row.total,
});
const audit = (tx: Tx, actor: Actor, id: string, operation: string, count: number) =>
  recordAudit(tx, actor, {
    action: "certificate.batch",
    targetType: "certificate",
    targetId: id,
    metadata: { operation, count },
  });
export async function createBatch(ctx: Context, request: BatchCreate) {
  const { app, actor } = ctx;
  const { revision, idempotencyKey, ...input } = request;
  const creator = owner(actor),
    digest = hash(request);
  const prior = async (db: Executor) => {
    const [row] = await db
      .select()
      .from(b)
      .where(and(eq(b.creator, creator), eq(b.requestKey, idempotencyKey)));
    if (row && row.digest !== digest) conflict();
    return row;
  };
  const existing = await prior(app.db);
  if (existing) return header(existing);
  const { result, ids, accountKey, directory, registered } = await inspect(ctx, input);
  const groups = result.groups.filter((g) => !g.reasons.includes("duplicate"));
  return app.db.transaction(async (tx) => {
    await lockCertificateOrders(tx);
    const old = await prior(tx);
    if (old) return header(old);
    if (
      revision !== result.revision ||
      !groups.length ||
      groups.some((g) => g.action === "blocked") ||
      (!input.bind && input.replaceIds.length)
    )
      conflict();
    const current = await siteState(tx, input.siteId, true);
    const names = groups.flatMap((g) => g.names);
    if (
      hash(current.ids) !== hash(ids) ||
      names.some((name) => !current.domains.some((d) => certificateName(d) === name))
    )
      conflict();
    const [busy] = await tx
      .select({ id: c.id })
      .from(c)
      .where(
        and(
          or(
            inArray(c.status, ["pending", "issuing"]),
            eq(c.orderUncertain, true),
            ne(c.orderEnvelope, ""),
            sql`${c.batchItemId} is not null`,
          ),
          sql`${c.names} && ${sql.param(names, c.names)}`,
        ),
      )
      .limit(1);
    if (busy) conflict();
    const [batch] = await tx
      .insert(b)
      .values({
        creator,
        requestKey: idempotencyKey,
        digest,
        revision,
        siteId: input.siteId,
        previous: ids,
        replaceIds: input.replaceIds,
        grouping: input.grouping,
        bind: input.bind,
        supervised: input.supervised,
        total: groups.length,
      })
      .returning();
    if (!batch) conflict();
    const pending = groups.map((g) => ({
      g,
      id: randomUUID(),
      certificateId: g.certificateId ?? randomUUID(),
    }));
    const fresh = pending.filter(({ g }) => !g.certificateId);
    if (fresh.length)
      await tx.insert(c).values(
        fresh.map(({ g, id, certificateId }) => ({
          id: certificateId,
          name: g.names[0]?.slice(0, 100) ?? "",
          names: g.names,
          source: "acme",
          batchItemId: id,
          acmeAccountId: input.accountId,
          acme: {
            ca: result.ca,
            directoryUrl: directory ?? "",
            keyType: input.keyType,
            challenge: input.challenge,
            email: input.email,
            dnsCredentialId: input.challenge === "dns01" ? (input.dnsCredentialId ?? "") : "",
            accountKey,
            registered: JSON.stringify(g.names.map((n) => registered[n])),
          },
        })),
      );
    await tx.insert(i).values(
      pending.map(({ g, id, certificateId }) => ({
        id,
        batchId: batch.id,
        certificateId,
        lines: g.lines,
        names: g.names,
        status: g.certificateId
          ? input.bind
            ? "issued"
            : "completed"
          : input.supervised
            ? "held"
            : "queued",
      })),
    );
    await audit(tx, actor, batch.id, "create", groups.length);
    return header(batch);
  });
}

async function findBatch(db: Executor, id: string, writing = false) {
  const query = db.select().from(b).where(eq(b.id, id));
  const [batch] = await (writing ? query.for("update") : query);
  if (!batch) fail("CERTIFICATE_BATCH_NOT_FOUND", "batch not found");
  return batch;
}
export async function listBatches(db: Executor, input: { siteId?: string; offset: number }) {
  return (
    await db
      .select()
      .from(b)
      .where(input.siteId ? eq(b.siteId, input.siteId) : undefined)
      .orderBy(desc(b.createdAt), b.id)
      .offset(input.offset)
      .limit(50)
  ).map(header);
}
export async function getBatch(
  db: Executor,
  { id, offset, limit }: { id: string; offset: number; limit: number },
) {
  const batch = await findBatch(db, id);
  const rows = await db
    .select()
    .from(i)
    .where(eq(i.batchId, id))
    .orderBy(asc(i.lines), i.id)
    .offset(offset)
    .limit(limit);
  return {
    ...header(batch),
    items: rows.map(
      ({ batchId: _, updatedAt: __, ...row }): BatchItem => ({
        ...row,
        status: row.status as BatchItem["status"],
        retryAt: row.retryAt?.toISOString() ?? null,
      }),
    ),
  };
}
export async function exportBatch(db: Executor, id: string) {
  const { items } = await getBatch(db, { id, offset: 0, limit: 500 });
  const quote = (s: string) => `"${/^[\s=+@-]/.test(s) ? "'" : ""}${s.replaceAll('"', '""')}"`;
  return {
    csv: [
      "line,name,status,error",
      ...items.flatMap((x) =>
        x.names.map((n, j) => [String(x.lines[j]), n, x.status, x.error].map(quote).join(",")),
      ),
    ].join("\r\n"),
  };
}

async function bind(tx: Tx, app: AppContext, batch: Batch, rows: Item[]) {
  const { site, domains, ids } = await siteState(tx, batch.siteId, true);
  if (
    hash(ids) !== hash(batch.previous) ||
    rows.some((row) => row.names.some((name) => !domains.some((d) => certificateName(d) === name)))
  )
    conflict();
  const next = [
    ...new Set([
      ...rows.map((row) => row.certificateId as string),
      ...ids.filter((id) => !batch.replaceIds.includes(id)),
    ]),
  ];
  const settings = tlsSettings.parse({
    ...site.tlsSettings,
    certificateId: next[0],
    additionalCertificateIds: next.slice(1),
  });
  const revision = await writeHttps(app, tx, batch.siteId, settings, { actor: systemActor });
  await tx
    .update(i)
    .set({ status: "deploying", revision, error: "" })
    .where(and(eq(i.batchId, batch.id), eq(i.status, "issued")));
}
async function tryBinding(app: AppContext, id: string, selected?: string[]) {
  try {
    await app.db.transaction(async (tx) => {
      const batch = await findBatch(tx, id, true);
      if (!batch.bind || batch.supervised !== !!selected) return;
      const rows = await tx.select().from(i).where(eq(i.batchId, id)).for("update");
      if (!rows.every((r) => r.status === "issued")) return;
      if (selected && !rows.every((r) => selected.includes(r.id))) conflict();
      await bind(tx, app, batch, rows);
    });
  } catch {
    await app.db
      .update(i)
      .set({ status: "bindingFailed", error: "binding" })
      .where(and(eq(i.batchId, id), eq(i.status, "issued")));
  }
}

export async function changeBatch(
  { app, actor }: Context,
  input: { id: string; itemIds?: string[] },
  operation: "retry" | "advance" | "cancel",
) {
  const { id, itemIds } = input;
  const approved = await app.db.transaction(async (tx) => {
    const batch = await findBatch(tx, id, true);
    const rows = await tx
      .select()
      .from(i)
      .where(and(eq(i.batchId, id), itemIds ? inArray(i.id, itemIds) : undefined))
      .for("update");
    if (!rows.length || (itemIds && itemIds.length !== rows.length)) conflict();
    let binding = false;
    if (operation === "cancel") {
      const pending = rows.filter(
        (row) => !["completed", "deploying", "unknown"].includes(row.status),
      );
      if (pending.length) {
        await tx
          .update(i)
          .set({ status: "cancelled", retryAt: null })
          .where(
            inArray(
              i.id,
              pending.map((r) => r.id),
            ),
          );
        await tx
          .update(c)
          .set({ status: "error", lastError: "certificate_operation_failed", batchItemId: null })
          .where(
            and(
              inArray(
                c.batchItemId,
                pending.map((r) => r.id),
              ),
              ne(c.status, "issuing"),
              eq(c.orderEnvelope, ""),
              eq(c.orderUncertain, false),
            ),
          );
      }
    } else {
      const { domains } = await siteState(tx, batch.siteId, true);
      if (
        rows.some((r) => r.names.some((name) => !domains.some((d) => certificateName(d) === name)))
      )
        conflict();
      if (operation === "advance") {
        if (!batch.supervised) conflict();
        binding = rows.every((r) => r.status === "issued");
        if (
          !binding &&
          rows.some((r) => r.status !== "held" || (r.retryAt && r.retryAt > new Date()))
        )
          conflict();
        if (!binding)
          await tx
            .update(i)
            .set({ status: "queued" })
            .where(
              inArray(
                i.id,
                rows.map((r) => r.id),
              ),
            );
      } else {
        for (const row of rows) {
          if (
            !["failed", "bindingFailed"].includes(row.status) ||
            (row.retryAt && row.retryAt > new Date())
          )
            conflict();
          await tx
            .update(i)
            .set({
              status:
                row.status === "bindingFailed" ? "issued" : batch.supervised ? "held" : "queued",
              error: "",
              retryAt: null,
            })
            .where(eq(i.id, row.id));
        }
      }
    }
    await audit(tx, actor, id, operation, rows.length);
    return binding;
  });
  if (approved) await tryBinding(app, id, itemIds);
  return { ok: true as const };
}

const ready = () =>
  or(
    and(inArray(i.status, ["queued", "limited"]), or(isNull(i.retryAt), lt(i.retryAt, new Date()))),
    and(inArray(i.status, active), lt(i.updatedAt, new Date(Date.now() - 11 * 60000))),
  );
async function claim(app: AppContext, id: string) {
  return app.db.transaction(async (tx) => {
    await lockCertificateOrders(tx);
    const [task] = await tx
      .select()
      .from(i)
      .where(and(eq(i.id, id), ready()))
      .for("update");
    if (!task?.certificateId) return;
    const batch = await findBatch(tx, task.batchId);
    const [cert] = await tx.select().from(c).where(eq(c.id, task.certificateId)).for("update");
    const stop = async (status: string, error: string, retryAt: Date | null = null) => {
      await tx.update(i).set({ status, error, retryAt }).where(eq(i.id, id));
    };
    if (!cert || cert.orderUncertain) return stop("unknown", "order");
    if (batch.supervised && task.updatedAt.getTime() < Date.now() - 90000) return stop("held", "");
    if (cert.chainPem) return stop(batch.bind ? "issued" : "completed", "");
    const domains = await tx
      .select()
      .from(schema.siteDomain)
      .where(eq(schema.siteDomain.siteId, batch.siteId));
    if (
      task.names.some((name) => !domains.some((d) => namesHosts(d) && certificateName(d) === name))
    ) {
      await tx
        .update(c)
        .set({ status: "error", lastError: "http01_unserved", batchItemId: null })
        .where(and(eq(c.id, cert.id), eq(c.orderEnvelope, "")));
      return stop("cancelled", "ownership");
    }
    if (!cert.orderEnvelope) {
      const { directoryUrl = "", accountKey = "", registered = "[]" } = cert.acme;
      const domains: string[] = JSON.parse(registered);
      const q = quota(
        app,
        await recent(tx),
        task.names,
        directoryUrl,
        accountKey,
        Object.fromEntries(task.names.map((n, j) => [n, domains[j] as string])),
        await accountCooldown(tx, accountKey),
      );
      if (q.retryAt) return stop(batch.supervised ? "held" : "limited", "quota", q.retryAt);
      await tx.insert(budget).values({ keys: q.keys });
    }
    await tx
      .update(i)
      .set({ status: "issuing", attempts: task.attempts + 1, retryAt: null, error: "" })
      .where(eq(i.id, id));
    return { cert, batch, task };
  });
}

const temporary = new Set([
  "dns_propagation_timeout",
  "dns_rate_limited",
  "dns_unavailable",
  "http01_apply_timeout",
  "acme_rate_limited",
  "acme_unreachable",
  "acme_directory_unreachable",
  "acme_server_internal",
  "acme_order_timeout",
  "acme_order_not_ready",
  "acme_validation_timeout",
  "certd_timeout",
]);
async function runOne(app: AppContext, id: string) {
  const taken = await claim(app, id);
  if (!taken) return;
  const { cert, batch, task } = taken;
  await issueNow(app, cert.id, id);
  const [row] = await app.db.select().from(c).where(eq(c.id, cert.id));
  if (!row) return;
  let status: string;
  let retryAt: Date | null = null;
  if (row.chainPem) status = batch.bind ? "issued" : "completed";
  else if (row.orderUncertain) status = "unknown";
  else if (row.status === "pending" || row.status === "issuing")
    status = batch.supervised ? "held" : "queued";
  else if (
    (temporary.has(row.lastError) || (row.orderEnvelope && row.lastError === "certd_failed")) &&
    task.attempts < 5
  ) {
    status = batch.supervised ? "held" : "limited";
    retryAt = row.renewAt;
  } else {
    status = "failed";
    if (row.lastError === "acme_rate_limited") retryAt = row.renewAt;
  }
  await app.db.transaction(async (tx) => {
    await tx
      .update(i)
      .set({ status, retryAt, error: row.orderUncertain ? "order" : row.lastError })
      .where(and(eq(i.id, id), inArray(i.status, [...active, "issued"])));
    if (row.lastError === "acme_rate_limited" && row.renewAt && row.acme.accountKey) {
      const until = row.renewAt;
      await tx
        .insert(schema.dnsLease)
        .values({ key: cooldownKey(row.acme.accountKey), holder: randomUUID(), until })
        .onConflictDoUpdate({
          target: schema.dnsLease.key,
          set: { until },
          setWhere: lt(schema.dnsLease.until, until),
        });
    }
    if (["acme_unauthorized", "acme_incorrect_response", "acme_dns"].includes(row.lastError))
      await tx
        .insert(budget)
        .values({ keys: row.names.map((n) => `failure/${row.acme.accountKey}/${n}`) });
  });
}

function handshake(host: string, port: number, servername: string, fingerprint: string) {
  return new Promise<boolean>((resolve) => {
    const socket = connect({ host, port, servername, rejectUnauthorized: false, timeout: 3000 });
    const end = (ok = false) => {
      socket.destroy();
      resolve(ok);
    };
    socket.once("secureConnect", () =>
      end(
        socket.getPeerCertificate().fingerprint256?.replaceAll(":", "").toLowerCase() ===
          fingerprint,
      ),
    );
    socket.once("timeout", () => end());
    socket.once("error", () => end());
    socket.once("close", () => resolve(false));
  });
}

async function confirm(app: AppContext, item: Item) {
  if (!item.certificateId || !item.revision) return;
  const batch = await findBatch(app.db, item.batchId);
  const [existing] = await app.db
    .select({ id: schema.site.id })
    .from(schema.site)
    .where(eq(schema.site.id, batch.siteId));
  if (!existing) {
    await app.db
      .update(i)
      .set({ status: "cancelled", error: "ownership" })
      .where(eq(i.id, item.id));
    return;
  }
  const { site, ids } = await siteState(app.db, batch.siteId);
  const [cert] = await app.db.select().from(c).where(eq(c.id, item.certificateId));
  if (!cert || !ids.includes(cert.id)) {
    await app.db
      .update(i)
      .set({ status: "bindingFailed", error: "stale", confirmed: 0 })
      .where(and(eq(i.id, item.id), eq(i.status, "deploying")));
    return;
  }
  const nodes = await app.db
    .select({ node: schema.node, status: schema.nodeConfigStatus })
    .from(schema.node)
    .leftJoin(schema.nodeConfigStatus, eq(schema.node.id, schema.nodeConfigStatus.nodeId))
    .where(and(eq(schema.node.clusterId, site.clusterId), eq(schema.node.status, "active")));
  const ips = await nodeIpRows(
    app.db,
    nodes.map((n) => n.node.id),
  );
  let confirmed = 0;
  for (const { node, status } of nodes) {
    if (
      !isOnline(node.lastSeenAt) ||
      status?.state !== "applied" ||
      status.appliedRevision < item.revision ||
      status.certificateFailures.some((f) => f.certificateId === cert.id)
    )
      continue;
    const addresses = schedulingAddressesOf(ips.get(node.id) ?? []);
    if (!addresses.length) continue;
    let ok = true;
    for (const { address } of addresses)
      for (const port of portsOf(site).https)
        for (const name of item.names) {
          if (
            !(await handshake(address, port, name.replace(/^\*\./, "ew-check."), cert.fingerprint))
          )
            ok = false;
        }
    if (ok && portsOf(site).https.length) confirmed++;
  }
  await app.db
    .update(i)
    .set({
      confirmed,
      targets: nodes.length,
      status: confirmed > 0 && confirmed === nodes.length ? "completed" : "deploying",
    })
    .where(and(eq(i.id, item.id), eq(i.status, "deploying")));
}

export async function sweepBatches(app: AppContext) {
  await app.db
    .delete(schema.dnsLease)
    .where(
      and(
        sql`${schema.dnsLease.key} like 'acme-retry-after:%'`,
        lt(schema.dnsLease.until, new Date()),
      ),
    );
  await app.db.delete(budget).where(lt(budget.createdAt, new Date(Date.now() - 168 * hour)));
  const queued = await app.db
    .select({ id: i.id, acme: c.acme })
    .from(i)
    .innerJoin(c, eq(i.certificateId, c.id))
    .where(ready())
    .orderBy(asc(i.updatedAt), i.id)
    .limit(10);
  for (const row of queued) {
    if (row.acme.dnsCredentialId && (await renewalWaiting(app, row.acme.dnsCredentialId))) continue;
    await withLease(app.db, `batch-account:${row.acme.accountKey}`, 600, () =>
      withIssuanceLease(app, row.acme, () => runOne(app, row.id)),
    );
  }
  await app.db
    .update(i)
    .set({ status: "completed" })
    .where(
      and(
        eq(i.status, "issued"),
        inArray(i.batchId, app.db.select({ id: b.id }).from(b).where(eq(b.bind, false))),
      ),
    );
  const batches = await app.db
    .selectDistinct({ id: b.id })
    .from(b)
    .innerJoin(i, eq(b.id, i.batchId))
    .where(and(eq(i.status, "issued"), eq(b.supervised, false)));
  for (const batch of batches) await tryBinding(app, batch.id);
  const pending = await app.db
    .select()
    .from(i)
    .where(eq(i.status, "deploying"))
    .orderBy(i.updatedAt)
    .limit(10);
  for (const row of pending) await confirm(app, row);
}
