import { isDeepStrictEqual } from "node:util";
import {
  type DiagnosticCheck,
  type DiagnosticInput,
  type DiagnosticPlan,
  diagnosticPlan,
  diagnosticResult,
} from "@edgeweir/contract";
import { schema } from "@edgeweir/db";
import { and, eq, gt, gte, lt, lte, or, sql } from "drizzle-orm";
import type { AppContext } from "../lib/context";
import { fail } from "../lib/errors";
import { toAsciiHost } from "../lib/idna";
import { lockDiagnostics } from "../lib/locks";
import { withinDeadline } from "../lib/outbound";
import { formatDomain } from "../lib/site-domains";
import { logCutoff, logRetentionSetting } from "./access-logs";
import { type Actor, recordAudit } from "./audit";
import { resolveHosts } from "./cache-tasks";
import {
  certificateEvidence,
  originEvidence,
  sampleEvidence,
  snapshot,
} from "./diagnostic-evidence";
import { dnsEvidence, evidence, probeEdge } from "./diagnostic-network";
import type { Executor } from "./revisions";
import { findSite } from "./sites";

const table = schema.siteDiagnostic;
const budget = 20000;
const day = 86400000;
const controllers = new Map<string, AbortController>();
type Ref = { id: string; run: string };
type Row = typeof table.$inferSelect;

async function owner(db: Executor, id: string, host: string) {
  const row = (await resolveHosts(db, [host], { single: true })).get(host)?.[0];
  if (!row || row.siteId !== id) fail("DIAGNOSTIC_NOT_FOUND", "no matching host");
  return row;
}

async function retention(app: AppContext) {
  const settings = await logRetentionSetting(app);
  return settings.storage === "clickhouse" ? settings.clickhouseDays : settings.postgresDays;
}

async function visible(db: Executor, ref: Ref, days: number) {
  const now = Date.now();
  const [row] = await db
    .select()
    .from(table)
    .where(
      and(eq(table.siteId, ref.id), eq(table.id, ref.run), gt(table.expiresAt, new Date(now))),
    );
  if (!row || (await owner(db, ref.id, row.host)).domainId !== row.domainId)
    fail("DIAGNOSTIC_NOT_FOUND", "diagnostic unavailable");
  const result = diagnosticResult.parse({
    ...row,
    run: row.id,
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
  });
  if (
    [
      row.createdAt.getTime(),
      ...result.checks.filter((c) => c.requestRef).map((c) => Date.parse(c.observedAt)),
    ].some((t) => t < logCutoff(now, days))
  )
    fail("DIAGNOSTIC_NOT_FOUND", "diagnostic expired");
  return result;
}

export async function maintainDiagnostics(app: AppContext) {
  const now = Date.now();
  // Only the last two UTC days can contain samples beyond a shortened retention window.
  const days = await retention(app);
  const cutoff = new Date(logCutoff(now, days));
  await app.db
    .delete(table)
    .where(
      or(
        lte(table.expiresAt, new Date(now)),
        lt(table.createdAt, cutoff),
        days <= 2
          ? sql`exists (select 1 from jsonb_array_elements(${table.checks}) c where c ? 'requestRef' and (c->>'observedAt')::timestamptz < ${cutoff.toISOString()}::timestamptz)`
          : undefined,
      ),
    );
  await app.db
    .update(table)
    .set({ state: "unknown" })
    .where(and(eq(table.state, "running"), lte(table.createdAt, new Date(now - budget))));
}

export async function readDiagnostic(app: AppContext, ref: Ref) {
  const result = await visible(app.db, ref, await retention(app));
  if (result.state === "running" && Date.parse(result.createdAt) + budget <= Date.now()) {
    await maintainDiagnostics(app);
    return visible(app.db, ref, await retention(app));
  }
  return result;
}

export async function cancelDiagnostic(app: AppContext, ref: Ref, actor: Actor) {
  const days = await retention(app);
  await app.db.transaction(async (tx) => {
    await visible(tx, ref, days);
    const changed = await tx
      .update(table)
      .set({ state: "cancelled" })
      .where(and(eq(table.id, ref.run), eq(table.state, "running")))
      .returning({ id: table.id });
    if (changed.length)
      await recordAudit(tx, actor, {
        action: "site.cancel_diagnostic",
        targetType: "site",
        targetId: ref.id,
        metadata: { run: ref.run },
      });
  });
  controllers.get(ref.run)?.abort();
  return { run: ref.run };
}

export async function startDiagnostic(app: AppContext, request: DiagnosticInput, actor: Actor) {
  const host = toAsciiHost(request.host);
  if (!host?.includes(".") || /\.(?:\d+|0x[\da-f]+)$/.test(host))
    fail("DOMAIN_INVALID", "invalid host", { domain: request.host });
  const input = { ...request, host };
  const now = Date.now();
  const days = await retention(app);
  const checks: DiagnosticCheck[] = [];
  const job = await app.db.transaction(async (tx) => {
    await tx.execute(sql`set local statement_timeout = '3s'`);
    await lockDiagnostics(tx);
    const site = await findSite(tx, input.id, true);
    const route = await owner(tx, input.id, host);
    if (!route.enabled) fail("SITE_DISABLED", "site disabled");
    const recent = await tx
      .select({
        id: table.id,
        domainId: table.domainId,
        siteId: table.siteId,
        host: table.host,
        state: table.state,
        mode: table.mode,
        createdAt: table.createdAt,
        expiresAt: table.expiresAt,
        plan: table.plan,
      })
      .from(table)
      .where(gte(table.createdAt, new Date(now - 60000)));
    if (
      recent.some(
        (r) =>
          r.siteId === site.id &&
          r.host === host &&
          r.state === "running" &&
          r.createdAt.getTime() > now - budget,
      )
    )
      fail("DIAGNOSTIC_BUSY", "diagnostic in progress");
    if (recent.length >= 5) fail("DIAGNOSTIC_RATE_LIMITED", "diagnostic rate limit");
    checks.push(evidence("domain", "passed", route.kind, "routing", formatDomain(route), host));
    const { plan, addresses } = await snapshot(tx, site, input, (c) => checks.push(c));
    if (input.mode === "active") {
      const preview = recent.find(
        (r) =>
          r.id === input.confirmRun &&
          r.domainId === route.domainId &&
          r.siteId === site.id &&
          r.host === host &&
          r.mode === "passive" &&
          r.expiresAt.getTime() > now &&
          ["failed", "partial", "succeeded"].includes(r.state),
      );
      if (
        !preview ||
        !plan.targets.length ||
        !isDeepStrictEqual(diagnosticPlan.parse(preview.plan), plan)
      )
        fail("DIAGNOSTIC_CHANGED", "refresh diagnostic preview");
    }
    if (Date.now() - now >= 3000) fail("DIAGNOSTIC_TIMEOUT", "diagnostic snapshot timed out");
    const [row] = await tx
      .insert(table)
      .values({
        siteId: site.id,
        domainId: route.domainId,
        mode: input.mode,
        host,
        plan,
        checks,
        createdAt: new Date(now),
        expiresAt: new Date(Math.min(now + day, logCutoff(now, 1) + days * day)),
      })
      .returning();
    if (!row) throw new Error("diagnostic insert failed");
    await recordAudit(tx, actor, {
      action: "site.diagnose",
      targetType: "site",
      targetId: site.id,
      metadata: { run: row.id, mode: input.mode, targets: plan.targets.length },
    });
    return {
      row,
      site,
      plan,
      addresses,
      since: Math.max(route.domainCreatedAt.getTime(), logCutoff(now, days), now - day),
    };
  });
  const run = job.row.id;
  const controller = new AbortController();
  controllers.set(run, controller);
  const signal = AbortSignal.any([
    controller.signal,
    AbortSignal.timeout(Math.max(0, job.row.createdAt.getTime() + budget - Date.now())),
  ]);
  void collect(app, input, job, checks, days, signal)
    .catch(async () => {
      await app.db
        .update(table)
        .set({ state: "unknown" })
        .where(and(eq(table.id, run), eq(table.state, "running")));
    })
    .catch(() => app.log.warn("diagnostic interrupted", { run }))
    .finally(() => controllers.delete(run));
  return { run };
}

async function collect(
  app: AppContext,
  input: DiagnosticInput,
  job: {
    row: Row;
    site: typeof schema.site.$inferSelect;
    plan: DiagnosticPlan;
    addresses: string[];
    since: number;
  },
  checks: DiagnosticCheck[],
  days: number,
  signal: AbortSignal,
) {
  const { row, site, plan, addresses, since } = job;
  const running = and(eq(table.id, row.id), eq(table.state, "running"));
  const emit = (check: DiagnosticCheck) => checks.push(check);
  async function step(
    name: DiagnosticCheck["name"],
    task: (abort: AbortSignal, add: typeof emit) => Promise<unknown>,
    source = "console",
  ) {
    const abort = AbortSignal.any([signal, AbortSignal.timeout(3000)]);
    try {
      abort.throwIfAborted();
      await withinDeadline(
        task(abort, (c) => (abort.aborted ? 0 : emit(c))),
        abort,
      );
    } catch {
      emit(evidence(name, "unknown", abort.aborted ? "TIMEOUT" : "UNAVAILABLE", source));
    }
  }
  let fingerprints: string[] = [];
  await Promise.all([
    step("dns", (a, add) => dnsEvidence(input, addresses, a, add)),
    step("origin", (_, add) => originEvidence(app, site.id, since, add)),
    step("cache", (_, add) =>
      sampleEvidence(app, input, site, since, row.createdAt.getTime(), add),
    ),
    step("tls", async (_, add) => {
      fingerprints = await certificateEvidence(app.db, site, input.host, add);
    }),
  ]);
  if (!checks.some((c) => c.name === "protection"))
    emit(evidence("protection", "unknown", "UNAVAILABLE", "logs"));
  if (input.mode === "active") {
    await app.db.update(table).set({ checks }).where(running);
    for (const target of plan.targets) {
      if (signal.aborted) break;
      const permitted = async () => {
        const current = await visible(app.db, { id: site.id, run: row.id }, days);
        if (current.state !== "running") return false;
        const fresh = await findSite(app.db, site.id);
        if (
          !fresh.enabled ||
          fresh.clusterId !== site.clusterId ||
          fresh.updatedAt.getTime() !== site.updatedAt.getTime()
        )
          return false;
        const snapshotNow = await snapshot(app.db, fresh, input, () => {});
        return isDeepStrictEqual(snapshotNow.plan, plan);
      };
      await step(
        "tls",
        (a, add) =>
          probeEdge(
            app,
            input.host,
            target.http ? plan : { ...plan, path: null },
            target.address,
            fingerprints,
            a,
            add,
            permitted,
          ),
        target.address,
      );
      if (!signal.aborted) await app.db.update(table).set({ checks }).where(running);
    }
  }
  if (!checks.some((c) => c.name === "probe"))
    emit(evidence("probe", "skipped", input.mode === "passive" ? "PASSIVE" : "NO_HTTP", "console"));
  const order = ["failed", "warning", "unknown", "passed", "skipped"];
  checks.sort((a, b) => order.indexOf(a.state) - order.indexOf(b.state));
  const incomplete =
    input.mode === "active" &&
    (plan.targets.length < plan.total || checks.some((c) => c.reason === "REFUSED"));
  const state = checks.some((c) => c.state === "failed")
    ? "failed"
    : checks.some((c) => c.state === "unknown" || c.state === "warning") ||
        signal.aborted ||
        incomplete
      ? "partial"
      : "succeeded";
  const expiresAt = new Date(
    Math.min(
      row.expiresAt.getTime(),
      ...checks
        .filter((c) => c.requestRef)
        .map((c) => logCutoff(Date.parse(c.observedAt), 1) + days * day),
    ),
  );
  await app.db.update(table).set({ checks, state, expiresAt }).where(running);
}
