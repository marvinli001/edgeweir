import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import {
  type SiteSnapshot,
  siteSnapshot,
  type TemplateApply,
  type TemplatePreviewRow,
  type TemplateRun,
  type TemplateSource,
  type TemplateTarget,
  type TemplateTicket,
  templateSource,
  templateSubmission,
} from "@edgeweir/contract";
import { schema } from "@edgeweir/db";
import { ORPCError } from "@orpc/server";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import type { AppContext } from "../lib/context";
import { decodeMasterKey } from "../lib/envelope";
import { fail } from "../lib/errors";
import { type Actor, recordAudit } from "./audit";
import { type Executor, publishRevision, type Tx } from "./revisions";
import { publishBatch } from "./site-batch";
import { stableJson } from "./site-copy";
import { conflict, describe, digest, RestoreConflict, stage, type Undo } from "./template-snapshot";

const {
  siteTemplate: templates,
  siteTemplateVersion: versions,
  siteTemplateRun: runs,
  siteTemplateItem: items,
} = schema;
const owner = (a: Actor) => `${a.type}/${a.keyId ?? a.id}`;
type Context = { app: AppContext; actor: Actor };
const notFound = (): never => fail("TEMPLATE_NOT_FOUND", "template or run not found");
const header = (row: typeof templates.$inferSelect) => ({
  ...row,
  createdAt: row.createdAt.toISOString(),
});

export async function listTemplates(db: Executor) {
  return (
    await db.select().from(templates).orderBy(asc(templates.archived), asc(templates.name))
  ).map(header);
}
async function template(db: Executor, id: string, lock = false) {
  const query = db.select().from(templates).where(eq(templates.id, id));
  const [row] = await (lock ? query.for("update") : query);
  return row ?? notFound();
}
export async function getTemplate(db: Executor, id: string) {
  const row = await template(db, id);
  const history = await db
    .select()
    .from(versions)
    .where(eq(versions.templateId, id))
    .orderBy(desc(versions.version));
  return {
    ...header(row),
    versions: history
      .filter((v) => v.version <= row.version)
      .map((v) => ({
        ...describe(siteSnapshot.parse(v.snapshot)),
        version: v.version,
        creator: v.creator,
        createdAt: v.createdAt.toISOString(),
      })),
  };
}
async function versionOf(tx: Tx, id: string, version: number) {
  const [row] = await tx
    .select()
    .from(versions)
    .where(and(eq(versions.templateId, id), eq(versions.version, version)));
  return row ?? notFound();
}
type Edit = { name: string; description: string; snapshot: SiteSnapshot };
type Ref = { id: string; version: number };
async function current(tx: Tx, ref: Ref) {
  const row = await template(tx, ref.id, true);
  if (row.version !== ref.version || row.archived) conflict();
  return row;
}
export async function saveTemplate(
  { app, actor }: Context,
  input: Edit | (Ref & (Edit | { from: number })),
) {
  return app.db
    .transaction(async (tx) => {
      const creator = owner(actor);
      const existing = "id" in input ? await current(tx, input) : undefined;
      const { name, description } = "name" in input ? input : (existing ?? notFound());
      const snapshot =
        "from" in input
          ? siteSnapshot.parse((await versionOf(tx, input.id, input.from)).snapshot)
          : input.snapshot;
      const [row] = existing
        ? await tx
            .update(templates)
            .set({ name, description, version: existing.version + 1 })
            .where(eq(templates.id, existing.id))
            .returning()
        : await tx
            .insert(templates)
            .values({ name, description, creator })
            .onConflictDoNothing()
            .returning();
      if (!row) conflict();
      await tx.insert(versions).values({
        templateId: row.id,
        version: row.version,
        creator,
        snapshot,
        digest: digest(snapshot),
      });
      await recordAudit(tx, actor, {
        action: "site_template.save",
        targetType: "site_template",
        targetId: row.id,
        metadata: {
          version: row.version,
          parts: Object.keys(snapshot.parts),
          from: "from" in input ? input.from : undefined,
        },
      });
      return getTemplate(tx, row.id);
    })
    .catch((e: unknown) => {
      if ((e as { cause?: { code?: string } }).cause?.code === "23505") conflict();
      throw e;
    });
}
export function archiveTemplate({ app, actor }: Context, input: Ref) {
  return app.db.transaction(async (tx) => {
    const row = await current(tx, input);
    await tx.update(templates).set({ archived: true }).where(eq(templates.id, row.id));
    await recordAudit(tx, actor, {
      action: "site_template.archive",
      targetType: "site_template",
      targetId: row.id,
      metadata: { version: row.version },
    });
    return header({ ...row, archived: true });
  });
}

async function checkSource(tx: Tx, { snapshot, library }: TemplateSource) {
  if (!Object.keys(snapshot.parts).length) fail("TEMPLATE_UNSAFE", "empty snapshot");
  if (library) {
    await current(tx, library);
    if ((await versionOf(tx, library.id, library.version)).digest !== digest(snapshot)) conflict();
  }
}
function sign(
  { app, actor }: Context,
  source: TemplateSource,
  target: TemplateTarget,
  ticket: Omit<TemplateTicket, "signature">,
) {
  const key = hkdfSync(
    "sha256",
    decodeMasterKey(app.env.EDGEWEIR_MASTER_KEY),
    "edgeweir/site-template/v1",
    "preview",
    32,
  );
  return createHmac("sha256", Buffer.from(key))
    .update(stableJson([owner(actor), digest(source), target, ticket]))
    .digest("hex");
}
type Submission = TemplateApply["targets"][number];
function verify(ctx: Context, source: TemplateSource, { ticket, confirm, ...target }: Submission) {
  const { signature, ...data } = ticket;
  if (
    ticket.expiresAt <= Date.now() ||
    !timingSafeEqual(
      Buffer.from(signature, "hex"),
      Buffer.from(sign(ctx, source, target, data), "hex"),
    )
  )
    conflict();
  if (ticket.risks.some((r) => !confirm.includes(r))) fail("TEMPLATE_CONFIRM", "confirm each risk");
}
const code = (error: unknown) =>
  error instanceof ORPCError ? error.code : "INTERNAL_SERVER_ERROR";
class Preview {
  constructor(readonly row: TemplatePreviewRow) {}
}
export async function previewTemplates(
  ctx: Context,
  { targets, ...source }: TemplateSource & { targets: TemplateTarget[] },
) {
  const rows: TemplatePreviewRow[] = [];
  for (const target of targets) {
    const { siteId } = target;
    try {
      await ctx.app.db.transaction(async (tx) => {
        await checkSource(tx, source);
        const { site, changes, revision, risks } = await stage(
          tx,
          ctx.app,
          ctx.actor,
          source.snapshot,
          target,
        );
        if (changes.length)
          await publishRevision(tx, {
            actor: ctx.actor,
            clusterId: site.clusterId,
            site: siteId,
            reason: { code: "site_template_applied", params: { site: site.name } },
          });
        const ticket = { revision, expiresAt: Date.now() + 600000, risks };
        throw new Preview({
          siteId,
          changes,
          error: null,
          ticket: { ...ticket, signature: sign(ctx, source, target, ticket) },
        });
      });
    } catch (e) {
      rows.push(
        e instanceof Preview ? e.row : { siteId, changes: [], error: code(e), ticket: null },
      );
    }
  }
  return rows;
}

const runHeader = (r: typeof runs.$inferSelect) => ({
  id: r.id,
  requestId: r.requestId,
  createdAt: r.createdAt.toISOString(),
});
export async function listRuns({ app, actor }: Context) {
  return (
    await app.db
      .select()
      .from(runs)
      .where(eq(runs.owner, owner(actor)))
      .orderBy(desc(runs.createdAt))
      .limit(100)
  ).map(runHeader);
}
async function owned(db: Executor, actor: Actor, id: string) {
  const [run] = await db
    .select()
    .from(runs)
    .where(and(eq(runs.owner, owner(actor)), eq(runs.id, id)));
  return run ?? notFound();
}
export async function getRun({ app, actor }: Context, id: string): Promise<TemplateRun> {
  const run = await owned(app.db, actor, id);
  const source = templateSource.parse(run.source);
  const rows = await app.db
    .select({ row: items, name: schema.site.name })
    .from(items)
    .leftJoin(schema.site, eq(schema.site.id, items.siteId))
    .where(eq(items.runId, id))
    .orderBy(asc(items.siteId));
  return {
    ...runHeader(run),
    source,
    slots: describe(source.snapshot).slots,
    items: rows.map(({ row, name }) => {
      const { siteId, bindings } = templateSubmission.parse(row.target);
      return {
        target: { siteId, bindings },
        name: name ?? "",
        status: row.status as TemplateRun["items"][number]["status"],
        attempts: row.attempts,
        error: row.error,
        revision: row.revision,
        restoredRevision: row.restoredRevision,
        updatedAt: row.updatedAt.toISOString(),
        changed: (row.undo as Undo | null)?.changed ?? [],
        conflicts: (row.undo as Undo | null)?.conflicts ?? [],
      };
    }),
  };
}

export async function enqueueTemplates(ctx: Context, input: TemplateApply) {
  const { app, actor } = ctx;
  const { requestId, targets, ...source } = input;
  const hash = digest(input);
  return app.db.transaction(async (tx) => {
    const [run] = await tx
      .insert(runs)
      .values({ owner: owner(actor), requestId, source, digest: hash })
      .onConflictDoNothing()
      .returning();
    if (!run) {
      const [existing] = await tx
        .select()
        .from(runs)
        .where(and(eq(runs.owner, owner(actor)), eq(runs.requestId, requestId)));
      if (!existing || existing.digest !== hash)
        fail("IDEMPOTENCY_KEY_MISMATCH", "request id reused with different settings");
      return existing.id;
    }
    await checkSource(tx, source);
    for (const target of targets) verify(ctx, source, target);
    await tx
      .insert(items)
      .values(targets.map((target) => ({ runId: run.id, siteId: target.siteId, target })));
    await recordAudit(tx, actor, {
      action: "site_template.run",
      targetType: "site_template",
      targetId: run.id,
      metadata: { count: targets.length, library: source.library },
    });
    return run.id;
  });
}

const itemWhere = (id: string, siteId: string) =>
  and(eq(items.runId, id), eq(items.siteId, siteId));
const attempt = { updatedAt: sql.raw("clock_timestamp()"), attempts: sql`${items.attempts}+1` };
async function processGroup(ctx: Context, id: string, source: TemplateSource, siteIds: string[]) {
  const { app, actor } = ctx;
  try {
    await app.db.transaction(async (tx) => {
      await checkSource(tx, source);
      const staged: Awaited<ReturnType<typeof stage>>[] = [];
      for (const siteId of siteIds) {
        const [row] = await tx
          .select()
          .from(items)
          .where(and(itemWhere(id, siteId), eq(items.status, "queued")))
          .for("update");
        if (!row) continue;
        const target = templateSubmission.parse(row.target);
        try {
          const result = await tx.transaction((sp) =>
            stage(sp, app, actor, source.snapshot, target, target.ticket.revision),
          );
          staged.push(result);
        } catch (e) {
          await tx
            .update(items)
            .set({ ...attempt, status: "failed", error: code(e) })
            .where(itemWhere(id, siteId));
        }
      }
      const { revisions } = await publishBatch(
        tx,
        actor,
        staged.filter((r) => r.undo.changed.length).map((r) => r.site),
        {
          single: "site_template_applied",
          several: "sites_template_applied",
          action: "site.template_apply",
          metadata: { runId: id, library: source.library },
        },
      );
      for (const { site, undo } of staged) {
        const revision = undo.changed.length
          ? revisions.find((r) => r.clusterId === site.clusterId)?.revision
          : null;
        await tx
          .update(items)
          .set({ ...attempt, status: "succeeded", error: null, undo, revision })
          .where(itemWhere(id, site.id));
      }
    });
  } catch (e) {
    // A cluster compilation failure rolls back the group. Isolate the failing site.
    if (siteIds.length > 1) {
      for (const siteId of siteIds) await processGroup(ctx, id, source, [siteId]);
    } else if (siteIds[0]) {
      await app.db
        .update(items)
        .set({ ...attempt, status: "failed", error: code(e) })
        .where(and(itemWhere(id, siteIds[0]), eq(items.status, "queued")));
    }
  }
}
export async function resumeRun(ctx: Context, id: string, firstGroupOnly = false) {
  const run = await getRun(ctx, id);
  const pending = run.items.filter((i) => i.status === "queued").map((i) => i.target.siteId);
  if (firstGroupOnly) pending.splice(10);
  for (let i = 0; i < pending.length; i += 10)
    await processGroup(ctx, id, run.source, pending.slice(i, i + 10));
  return getRun(ctx, id);
}
export async function retryItem(ctx: Context, id: string, target: Submission) {
  const run = await owned(ctx.app.db, ctx.actor, id);
  const source = templateSource.parse(run.source);
  verify(ctx, source, target);
  const queued = await ctx.app.db.transaction(async (tx) => {
    const where = itemWhere(id, target.siteId);
    const [item] = await tx.select().from(items).where(where).for("update");
    if (!item) return notFound();
    if (
      item.status !== "failed" ||
      templateSubmission.parse(item.target).ticket.signature === target.ticket.signature
    )
      return false;
    await tx
      .update(items)
      .set({ target, status: "queued", updatedAt: new Date(), error: null })
      .where(where);
    await recordAudit(tx, ctx.actor, {
      action: "site_template.run",
      targetType: "site_template",
      targetId: id,
      metadata: { retry: target.siteId },
    });
    return true;
  });
  if (queued) await processGroup(ctx, id, source, [target.siteId]);
  return getRun(ctx, id);
}
export async function restoreItem(ctx: Context, id: string, siteId: string) {
  const { app, actor } = ctx;
  const run = await owned(app.db, actor, id);
  await app.db.transaction(async (tx) => {
    const where = itemWhere(id, siteId);
    const [row] = await tx.select().from(items).where(where).for("update");
    if (!row) return notFound();
    if (row.status === "restored") return;
    if (!row.undo) conflict();
    const undo = row.undo as Undo;
    const target = templateSubmission.parse(row.target);
    try {
      const restoredRevision = await tx.transaction(async (sp) => {
        const { site, changes } = await stage(
          sp,
          app,
          actor,
          templateSource.parse(run.source).snapshot,
          target,
          undefined,
          undo,
        );
        const revision = changes.length
          ? (
              await publishRevision(sp, {
                actor,
                clusterId: site.clusterId,
                site: site.id,
                reason: { code: "site_template_restored", params: { site: site.name } },
              })
            ).row.revision
          : null;
        await recordAudit(sp, actor, {
          action: "site.template_restore",
          targetType: "site",
          targetId: site.id,
          metadata: { runId: id, revision },
        });
        return revision;
      });
      await tx
        .update(items)
        .set({
          status: "restored",
          restoredRevision,
          error: null,
          updatedAt: new Date(),
          undo: { ...undo, conflicts: [] },
        })
        .where(where);
    } catch (e) {
      await tx
        .update(items)
        .set({
          status: "conflict",
          error: e instanceof RestoreConflict ? "TEMPLATE_CONFLICT" : code(e),
          updatedAt: new Date(),
          undo: { ...undo, conflicts: e instanceof RestoreConflict ? e.conflicts : [] },
        })
        .where(where);
    }
  });
  return getRun(ctx, id);
}
