import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { cluster, node, site } from "./core";

const siteId = () =>
  uuid("site_id")
    .notNull()
    .references(() => site.id, { onDelete: "cascade" });
const clusterId = () =>
  uuid("cluster_id")
    .notNull()
    .references(() => cluster.id, { onDelete: "cascade" });
const seconds = (name: string) => bigint(name, { mode: "number" });

export const defensePolicy = pgTable("defense_policy", {
  siteId: siteId().primaryKey(),
  clusterId: clusterId(),
  revision: uuid("revision").notNull(),
  settings: jsonb("settings").notNull(),
  paused: boolean("paused").notNull(),
  closed: seconds("closed").notNull(),
  epoch: text("epoch").notNull(),
  since: seconds("since").notNull(),
});

export const defenseBucket = pgTable(
  "defense_bucket",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    siteId: siteId(),
    nodeId: uuid("node_id")
      .notNull()
      .references(() => node.id, { onDelete: "cascade" }),
    revision: uuid("revision").notNull(),
    boot: text("boot").notNull(),
    sequence: bigint("sequence", { mode: "bigint" }).notNull(),
    shard: integer("shard").notNull(),
    start: seconds("start").notNull(),
    fault: text("fault").notNull(),
    counts: jsonb("counts").$type<Record<string, number>>().notNull(),
    missing: integer("missing").notNull(),
  },
  (t) => [
    uniqueIndex("defense_delivery").on(t.nodeId, t.boot, t.sequence, t.shard),
    uniqueIndex("defense_slot").on(t.siteId, t.revision, t.start, t.nodeId),
    index("defense_retention").on(t.start),
  ],
);

// The event is also the transactional outbox. Polls read live rows and replace the previous snapshot.
export const defenseEvent = pgTable(
  "defense_event",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    siteId: siteId(),
    clusterId: clusterId(),
    revision: uuid("revision").notNull(),
    end: seconds("end").notNull(),
    dimension: text("dimension").notNull(),
    value: text("value").notNull(),
    reason: text("reason").notNull(),
    decision: text("decision").notNull(),
    contributions: jsonb("contributions").$type<number[]>().notNull(),
    expected: integer("expected").notNull(),
    missing: integer("missing").notNull(),
    threshold: integer("threshold").notNull(),
    expires: seconds("expires").notNull(),
    cooldown: seconds("cooldown").notNull(),
    revoked: boolean("revoked").notNull().default(false),
    applied: jsonb("applied").$type<string[]>().notNull().default([]),
  },
  (t) => [
    uniqueIndex("defense_decision").on(t.siteId, t.revision, t.end, t.value),
    index("defense_expiry").on(t.clusterId, t.expires),
    index("defense_event_time").on(t.end),
  ],
);
