import * as z from "zod";

const draft = z.object({
  name: z.string().max(100),
  domainsText: z.string().max(52000),
  clusterId: z.uuid().optional(),
  address: z.string().max(1024),
  port: z.string().max(16),
  scheme: z.enum(["http", "https"]),
  hostHeader: z.string().max(259),
  cacheEnabled: z.boolean(),
  cachePrefix: z.string().max(1024),
  cacheTtl: z.string().max(32),
  respectOrigin: z.boolean(),
  requestId: z.uuid().optional(),
});

export type SiteDraft = z.infer<typeof draft>;
export function emptySiteDraft(clusterId?: string): SiteDraft {
  return {
    name: "",
    domainsText: "",
    clusterId,
    address: "",
    port: "",
    scheme: "http",
    hostHeader: "",
    cacheEnabled: true,
    cachePrefix: "/",
    cacheTtl: "3600",
    respectOrigin: true,
  };
}

export function parseSiteDraft(raw: string | null) {
  if (!raw || raw.length > 180000) return null;
  try {
    return draft.safeParse(JSON.parse(raw)).data ?? null;
  } catch {
    return null;
  }
}

export function serializeSiteDraft(value: SiteDraft) {
  // A pasted URL may contain credentials or a signed query. Persist only the form fields.
  const safe = draft.safeParse(value);
  if (
    !safe.success ||
    /[@/?#]/.test(value.address + value.hostHeader) ||
    /[@/?#]/.test(
      value.domainsText
        .split(/\s+/)
        .filter((token) => !token.startsWith("~"))
        .join(""),
    )
  )
    return null;
  return JSON.stringify(safe.data);
}
