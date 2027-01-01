import * as z from "zod";
import { ldhHost } from "./domains";

export const STREAM_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const;
const method = z.enum(STREAM_METHODS);
const host = z.string().toLowerCase().refine(ldhHost);
const path = z
  .string()
  .max(1024)
  .regex(/^\/[A-Za-z0-9_~.!$&'()+,=:@/-]*$/)
  .refine((p) => !p.includes("//") && !p.split("/").some((s) => s === "." || s === ".."));

export function segmentPrefix(prefix: string, value: string) {
  return prefix === "/" || value === prefix || value.startsWith(`${prefix}/`);
}

function reserved(value: string) {
  return ["/.edgeweir", "/.well-known/acme-challenge"].some((p) => segmentPrefix(p, value));
}

export const streamRequest = z.strictObject({ host, path, method });
const policy = z
  .strictObject({
    host,
    path: path.optional(),
    pathPrefix: path.refine((p) => p === "/" || !p.endsWith("/")).optional(),
    methods: z
      .array(method)
      .min(1)
      .max(STREAM_METHODS.length)
      .refine((values) => new Set(values).size === values.length),
    requestBuffering: z.boolean(),
    responseBuffering: z.boolean(),
    bypassCache: z.boolean(),
    idleTimeoutSeconds: z.number().int().min(15).max(3600),
  })
  .superRefine((p, ctx) => {
    if (!!p.path === !!p.pathPrefix || reserved(p.path ?? p.pathPrefix ?? ""))
      ctx.addIssue({
        code: "custom",
        path: ["path"],
        message: "Choose one non-reserved path or prefix",
      });
    if ((!p.requestBuffering || !p.responseBuffering) && !p.bypassCache)
      ctx.addIssue({
        code: "custom",
        path: ["bypassCache"],
        message: "Unbuffered traffic must bypass cache",
      });
  });
export type StreamPolicy = z.infer<typeof policy>;
export const streamPolicies = z
  .array(policy)
  .max(32)
  .superRefine((rows, ctx) => {
    const seen = new Set<string>();
    for (const [i, p] of rows.entries()) {
      for (const verb of p.methods) {
        const key = [p.host, p.path, p.pathPrefix, verb].join(" ");
        if (seen.has(key))
          ctx.addIssue({ code: "custom", path: [i, "methods"], message: "Duplicate stream scope" });
        seen.add(key);
      }
    }
  });

export function matchStreamPolicy(rows: StreamPolicy[], request: z.infer<typeof streamRequest>) {
  if (reserved(request.path)) return null;
  let best: number | null = null;
  let length = 0;
  for (const [index, p] of rows.entries()) {
    if (p.host !== request.host || !p.methods.includes(request.method)) continue;
    if (p.path === request.path) return index;
    if (p.pathPrefix && p.pathPrefix.length > length && segmentPrefix(p.pathPrefix, request.path)) {
      best = index;
      length = p.pathPrefix.length;
    }
  }
  return best;
}

const streamConflict = z.object({
  policy: z.number().int(),
  field: z.string(),
  source: z.string(),
});
export type StreamConflict = z.infer<typeof streamConflict>;

export const streamPreview = z.object({
  matchedPolicy: z.number().int().nullable(),
  conflicts: z.array(streamConflict),
  available: z.boolean(),
  previewHash: z.string(),
});
