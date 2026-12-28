import { oc } from "@orpc/contract";
import * as z from "zod";

const mode = z.enum(["passive", "active"]);
const ref = z.strictObject({ id: z.uuid(), run: z.uuid() });
export const diagnosticInput = z
  .strictObject({
    id: z.uuid(),
    host: z.string().trim().min(1).max(253),
    mode: mode.default("passive"),
    confirmRun: z.uuid().optional(),
    requestRef: z.string().min(1).max(256).optional(),
    requestId: z.string().min(1).max(128).optional(),
    range: z.number().int().min(1).max(1440).default(15),
    families: z
      .array(z.enum(["ipv4", "ipv6"]))
      .min(1)
      .max(2)
      .default(["ipv4", "ipv6"]),
  })
  .refine((i) => (i.mode === "active") === !!i.confirmRun && !(i.requestId && i.requestRef));

const diagnosticCheck = z.object({
  name: z.enum(["domain", "dns", "node", "tls", "origin", "cache", "protection", "probe"]),
  state: z.enum(["failed", "warning", "unknown", "passed", "skipped"]),
  reason: z.string(),
  observedAt: z.iso.datetime(),
  source: z.string(),
  expected: z.string(),
  observed: z.string(),
  revision: z.number().nullable(),
  nextAction: z.enum(["domains", "https", "origins", "cache", "logs", "clusters"]),
  requestRef: z.string().optional(),
});
export const diagnosticPlan = z.object({
  targets: z.array(
    z.object({ node: z.uuid(), region: z.string(), address: z.string(), http: z.boolean() }),
  ),
  total: z.number(),
  path: z.string().nullable(),
  port: z.number().nullable(),
});
export const diagnosticResult = z.object({
  run: z.uuid(),
  host: z.string(),
  mode,
  state: z.enum(["running", "cancelled", "failed", "partial", "succeeded", "unknown"]),
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  plan: diagnosticPlan,
  checks: z.array(diagnosticCheck),
});
export type DiagnosticInput = z.infer<typeof diagnosticInput>;
export type DiagnosticCheck = z.infer<typeof diagnosticCheck>;
export type DiagnosticPlan = z.infer<typeof diagnosticPlan>;
export type DiagnosticResult = z.infer<typeof diagnosticResult>;

export const diagnosticProcedures = {
  diagnose: oc
    .route({ method: "POST", path: "/sites/{id}/diagnostics", tags: ["sites"] })
    .input(diagnosticInput)
    .output(z.object({ run: z.uuid() })),
  diagnostic: oc
    .route({ method: "GET", path: "/sites/{id}/diagnostics/{run}", tags: ["sites"] })
    .input(ref)
    .output(diagnosticResult),
  cancelDiagnostic: oc
    .route({ method: "POST", path: "/sites/{id}/diagnostics/{run}/cancel", tags: ["sites"] })
    .input(ref)
    .output(z.object({ run: z.uuid() })),
};
