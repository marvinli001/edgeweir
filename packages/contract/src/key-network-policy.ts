import * as z from "zod";
import { normalizeClientCidr } from "./addresses";

export const networkPolicy = z
  .strictObject({
    mode: z.enum(["unrestricted", "allow"]),
    cidrs: z
      .array(
        z
          .string()
          .trim()
          .max(64)
          .transform((value, ctx) => {
            const cidr = normalizeClientCidr(value);
            if (!cidr || cidr.endsWith("/0")) {
              ctx.addIssue({ code: "custom", message: "Expected an IP address or nonzero CIDR" });
              return z.NEVER;
            }
            return cidr;
          }),
      )
      .max(64)
      .transform((values) => [...new Set(values)].sort()),
  })
  .refine(({ mode, cidrs }) => (mode === "allow") === cidrs.length > 0, {
    path: ["cidrs"],
    message: "Only allow mode requires a nonempty list",
  });
export type NetworkPolicy = z.infer<typeof networkPolicy>;

export const keyPolicyFields = {
  networkPolicy: networkPolicy.optional(),
  policyRevision: z.number().int().nonnegative(),
  networkMode: z.enum(["unrestricted", "allow"]),
  networkCount: z.number().int().nonnegative(),
  lastDeniedAt: z.string().nullable(),
};
export const createPolicyFields = {
  networkPolicy: networkPolicy.optional(),
  inheritFromKeyId: z.string().min(1).max(128).optional(),
};
export function singlePolicySource(input: {
  networkPolicy?: NetworkPolicy;
  inheritFromKeyId?: string;
}) {
  return !(input.networkPolicy && input.inheritFromKeyId);
}
