import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { certificateImport } from "../../src/web/lib/certificate-import";

it("keeps 500 rows with the same group name separate by site and preserves the source lines", () => {
  const sites = Array.from({ length: 10 }, () => randomUUID());
  const rows = Array.from({ length: 500 }, (_, i) => `${sites[i % 10]},www${i}.example.test,group`);
  const parsed = certificateImport(rows.join("\r\n"), "", true, true);
  expect(parsed.count).toBe(500);
  expect(parsed.sites.size).toBe(10);
  for (const [j, id] of sites.entries()) {
    const items = parsed.sites.get(id);
    expect(items).toHaveLength(50);
    expect(items?.[49]).toEqual({
      line: 491 + j,
      name: `www${490 + j}.example.test`,
      group: "group",
    });
  }
  expect(certificateImport("\nnot-a-site,example.test", "", true, false).invalidSite).toBe(2);
  expect(certificateImport([...rows, rows[0]].join("\n"), "", true, true).count).toBe(501);
});
