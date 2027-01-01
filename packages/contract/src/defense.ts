import { oc } from "@orpc/contract";
import * as z from "zod";
import { uuid } from "./schemas";

export const defenseSettings = z
  .strictObject({
    dimension: z.enum(["ip", "path", "subnet", "asn", "ja4"]),
    host: z
      .string()
      .max(253)
      .regex(/^[a-z0-9.-]*$/)
      .default(""),
    path: z
      .string()
      .max(256)
      .regex(/^\/[^?#\s]*$/)
      .default("/"),
    prefix: z.boolean().default(true),
    methods: z
      .array(z.enum(["GET", "HEAD", "POST", "PUT", "DELETE", "PATCH"]))
      .min(1)
      .max(6)
      .default(["GET", "HEAD"]),
    windowSeconds: z.union([z.literal(10), z.literal(30), z.literal(60)]),
    threshold: z.int().min(1).max(1000000000),
    minNodes: z.int().min(2).max(1000).default(2),
    coverage: z.int().min(50).max(100).default(50),
    consecutive: z.int().min(1).max(6).default(1),
    action: z.enum(["observe", "challenge", "ban"]).default("observe"),
    ttlSeconds: z.int().min(60).max(1800).default(300),
    cooldownSeconds: z.int().min(10).max(3600).default(60),
  })
  .refine((s) => s.action !== "ban" || s.dimension === "ip", { path: ["action"] })
  .refine((s) => s.action !== "challenge" || s.methods.every((m) => m === "GET" || m === "HEAD"), {
    path: ["methods"],
  });

const event = z.object({
  id: uuid,
  owner: z.literal("defense"),
  revision: uuid,
  end: z.int(),
  dimension: z.string(),
  value: z.string(),
  reason: z.string(),
  decision: z.enum(["observe", "challenge", "ban"]),
  count: z.int(),
  contributors: z.int(),
  contributions: z.array(z.int()),
  expectedNodes: z.int(),
  receivedNodes: z.int(),
  complete: z.boolean(),
  missing: z.int(),
  threshold: z.int(),
  expires: z.int(),
  cooldown: z.int(),
  revoked: z.boolean(),
  appliedNodes: z.int(),
});
const result = z.object({
  supported: z.boolean(),
  expectedNodes: z.int(),
  revision: uuid.nullable(),
  paused: z.boolean(),
  settings: defenseSettings.nullable(),
  events: z.array(event),
});
const update = z.strictObject({
  id: uuid,
  expectedRevision: uuid.nullable(),
  settings: defenseSettings,
});
const pause = z.strictObject({ id: uuid, expectedRevision: uuid, paused: z.boolean() });
const revoke = z.strictObject({ id: uuid, eventId: uuid, owner: z.literal("defense") });
const path = "/sites/{id}/defense";
export const defenseContract = {
  get: oc
    .route({ method: "GET", path, tags: ["sites"] })
    .input(z.strictObject({ id: uuid }))
    .output(result),
  update: oc
    .route({ method: "PUT", path, tags: ["sites"] })
    .input(update)
    .output(result),
  pause: oc
    .route({ method: "POST", path: "/sites/{id}/defense/pause", tags: ["sites"] })
    .input(pause)
    .output(result),
  revoke: oc
    .route({ method: "POST", path: "/sites/{id}/defense/events/{eventId}/revoke", tags: ["sites"] })
    .input(revoke)
    .output(result),
};
export type DefenseSettings = z.infer<typeof defenseSettings>;
export type DefenseState = z.infer<typeof result>;
export type DefenseChange = z.infer<typeof update> | z.infer<typeof pause> | z.infer<typeof revoke>;
