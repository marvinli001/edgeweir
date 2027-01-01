import { createHash } from "node:crypto";
import { createDatabase, type Database, schema } from "@edgeweir/db";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { recordAudit, systemActor } from "./services/audit";

async function readMarker() {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 65536) throw new Error("marker too long");
    chunks.push(Buffer.from(chunk));
  }
  if (!size) throw new Error("empty marker");
  const raw = Buffer.concat(chunks);
  const escaped = Buffer.from(JSON.stringify(raw.toString("utf8")).slice(1, -1));
  return (data: Buffer) => data.includes(raw) || data.includes(escaped);
}

// Never send the marker to PostgreSQL, even as a bound parameter. Statement logs
// and monitoring can survive the database being restored.
async function scan(db: Database, matches: (data: Buffer) => boolean) {
  return db.transaction(
    async (tx) => {
      const sources = new Map([
        ["extension", "select config::text as value from extension"],
        ["site_extension", "select config::text as value from site_extension"],
        ["site_extension_data", "select content as value from site_extension_data"],
        ["config_revision", "select ir as value from config_revision"],
        ["node", "select extension_status::text as value from node"],
        ["node_config_status", "select message as value from node_config_status"],
        ["idempotency_key", "select decode(response_body,'base64') as value from idempotency_key"],
        ...["audit_log", "access_log", "node_log_entry", "node_debug_log", "cache_task"].map(
          (name) => [name, `select row_to_json(t)::text as value from ${name} t`] as const,
        ),
      ]);
      const jobs = await tx.execute(sql`select to_regclass('pgboss.job') as jobs`);
      if (jobs.rows[0]?.jobs)
        sources.set("pgboss.job", "select row_to_json(t)::text as value from pgboss.job t");
      const hits: Record<string, number> = {};
      for (const [name, query] of sources) {
        await tx.execute(sql.raw(`declare audit_rows no scroll cursor for ${query}`));
        let count = 0;
        for (;;) {
          const { rows } = await tx.execute<{ value: Buffer | string }>(
            ["site_extension_data", "config_revision", "idempotency_key"].includes(name)
              ? sql`fetch next from audit_rows`
              : sql`fetch forward 128 from audit_rows`,
          );
          if (!rows.length) break;
          for (const { value } of rows)
            if (matches(typeof value === "string" ? Buffer.from(value) : value)) count++;
        }
        await tx.execute(sql`close audit_rows`);
        hits[name] = count;
      }
      return hits;
    },
    { accessMode: "read only", isolationLevel: "repeatable read" },
  );
}

async function retire(
  db: Database,
  args: string[],
  write: boolean,
  matches: (data: Buffer) => boolean,
) {
  const [siteId, id, name, expected] = z
    .tuple([z.uuid(), z.string(), z.string(), z.string().regex(/^[a-f0-9]{64}$/)])
    .parse(args);
  return db.transaction(
    async (tx) => {
      const binding = schema.siteExtension;
      const data = schema.siteExtensionData;
      const [entry] = await tx
        .select({ enabled: binding.enabled })
        .from(binding)
        .where(and(eq(binding.siteId, siteId), eq(binding.extensionId, id)));
      const target = and(eq(data.siteId, siteId), eq(data.extensionId, id), eq(data.name, name));
      const [item] = await tx.select().from(data).where(target);
      if (!item) return "absent";
      if (
        entry?.enabled ||
        item.sha256 !== expected ||
        createHash("sha256").update(item.content).digest("hex") !== expected ||
        !matches(Buffer.from(item.content))
      )
        throw new Error("unsafe retirement");
      if (!write) return "eligible";
      await tx.delete(data).where(target);
      await recordAudit(tx, systemActor, {
        action: "site.extension_data_delete",
        targetType: "site",
        targetId: siteId,
        metadata: { extension: id, name, sha256: expected, offline: true },
      });
      return "retired";
    },
    { accessMode: write ? "read write" : "read only", isolationLevel: "serializable" },
  );
}

try {
  const mode = z.enum(["scan", "dry-run", "retire", "verify"]).parse(process.argv[2]);
  const matches = await readMarker();
  const { db, pool } = createDatabase(z.string().min(1).parse(process.env.DATABASE_URL), () => {});
  try {
    if (mode === "scan" || mode === "verify") {
      if (process.argv.length !== 3) throw new Error("unexpected arguments");
      const hits = await scan(db, matches);
      process.stdout.write(`${JSON.stringify({ mode, hits })}\n`);
      if (mode === "verify" && Object.values(hits).some(Boolean)) process.exitCode = 2;
    } else {
      const result = await retire(db, process.argv.slice(3), mode === "retire", matches);
      process.stdout.write(`${JSON.stringify({ mode, result })}\n`);
    }
  } finally {
    await pool.end();
  }
} catch {
  process.stderr.write("Extension cleanup failed. Check input, disabled binding and database.\n");
  process.exitCode = 1;
}
