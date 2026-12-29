import {
  bigint,
  boolean,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

const created = () => timestamp("created_at", { withTimezone: true }).defaultNow().notNull();

export const siteTemplate = pgTable("site_template", {
  id: uuid().primaryKey().defaultRandom(),
  name: text().notNull().unique(),
  description: text().notNull(),
  archived: boolean().notNull().default(false),
  version: integer().notNull().default(1),
  creator: text().notNull(),
  createdAt: created(),
});

export const siteTemplateVersion = pgTable(
  "site_template_version",
  {
    templateId: uuid("template_id")
      .notNull()
      .references(() => siteTemplate.id),
    version: integer().notNull(),
    snapshot: jsonb().notNull(),
    digest: text().notNull(),
    creator: text().notNull(),
    createdAt: created(),
  },
  (t) => [primaryKey({ columns: [t.templateId, t.version] })],
);

export const siteTemplateRun = pgTable(
  "site_template_run",
  {
    id: uuid().primaryKey().defaultRandom(),
    owner: text().notNull(),
    requestId: uuid("request_id").notNull(),
    digest: text().notNull(),
    source: jsonb().notNull(),
    createdAt: created(),
  },
  (t) => [uniqueIndex("site_template_request").on(t.owner, t.requestId)],
);

// The receipt and the site's publication commit together. A rollback leaves the item queued.
export const siteTemplateItem = pgTable(
  "site_template_item",
  {
    runId: uuid("run_id")
      .notNull()
      .references(() => siteTemplateRun.id),
    siteId: uuid("site_id").notNull(),
    target: jsonb().notNull(),
    status: text().notNull().default("queued"),
    attempts: integer().notNull().default(0),
    error: text(),
    undo: jsonb(),
    revision: bigint({ mode: "number" }),
    restoredRevision: bigint("restored_revision", { mode: "number" }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.runId, t.siteId] })],
);
