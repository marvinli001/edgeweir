import { type BatchInput, uuid } from "@edgeweir/contract";

export function certificateImport(text: string, siteId: string, multi: boolean, manual: boolean) {
  const sites = new Map<string, BatchInput["items"]>();
  let count = 0;
  let invalidSite = 0;
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    if (!raw.trim()) continue;
    if (++count > 500) break;
    const fields = raw.split(",").map((field) => field.trim().replace(/^"([^"]*)"$/, "$1"));
    const target = multi ? (fields.shift() ?? "").toLowerCase() : siteId;
    if (multi && !uuid.safeParse(target).success) invalidSite ||= index + 1;
    const items = sites.get(target) ?? [];
    items.push({
      line: index + 1,
      name: fields.length > (manual ? 2 : 1) ? "" : (fields[0] ?? ""),
      group: manual ? fields[1] : undefined,
    });
    sites.set(target, items);
  }
  return { sites, count, invalidSite };
}
