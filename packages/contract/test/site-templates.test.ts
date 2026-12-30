import { describe, expect, it } from "vitest";
import { SITE_COPY_PARTS, siteSnapshot, siteTemplatesContract } from "../src";

describe("portable site settings", () => {
  it("08a reviews all copy parts and distinguishes an explicit clear from omission", () => {
    expect([...Object.keys(siteSnapshot.shape.parts.shape), "authRules"].sort()).toEqual(
      [...SITE_COPY_PARTS].sort(),
    );
    expect(siteSnapshot.parse({ schemaVersion: 1, parts: { cacheRules: [] } }).parts).toEqual({
      cacheRules: [],
    });
  });
  it.each([
    { markdown: { enabled: true, includePrefixes: ["/api-key/value"], excludePrefixes: [] } },
    { markdown: { enabled: true, includePrefixes: ["/bearer/value"], excludePrefixes: [] } },
    { authRules: [] },
    { certificateId: "private" },
    { originSettings: { origins: [] } },
    { logs: { sampleRate: 1, logHeaders: ["cookie"] } },
    { cacheTag: { keepCacheTag: true, secretEnvelope: "marker" } },
    {
      rules: {
        rulesBodyLimit: 0,
        rules: [
          {
            name: "x",
            phase: "waf-custom",
            enabled: true,
            expression: 'http.cookie eq "marker"',
            action: { kind: "allow" },
          },
        ],
      },
    },
    {
      bulkRedirects: [
        { source: "/old", target: "/new?token=marker", statusCode: 301, preserveQuery: false },
      ],
    },
    {
      errorPages: {
        pages: [
          { status: 404, template: "<script>marker</script>", redirectUrl: "", responseStatus: 0 },
        ],
        interceptOriginErrors: false,
      },
    },
  ])("08c rejects unreviewed input %j", (parts) => {
    expect(siteSnapshot.safeParse({ schemaVersion: 1, parts }).success).toBe(false);
  });
  it("08b bounds the batch and rejects duplicates", () => {
    const schema = siteTemplatesContract.preview["~orpc"].inputSchema;
    if (!schema) throw new Error("preview schema missing");
    const targets = Array.from({ length: 101 }, () => ({
      siteId: crypto.randomUUID(),
      bindings: [],
    }));
    const snapshot = { schemaVersion: 1, parts: { cacheTag: { keepCacheTag: true } } };
    expect(schema.safeParse({ snapshot, targets }).success).toBe(false);
    expect(schema.safeParse({ snapshot, targets: [targets[0], targets[0]] }).success).toBe(false);
    const id = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";
    expect(
      schema.safeParse({
        snapshot,
        targets: [id, id.toUpperCase()].map((siteId) => ({ siteId, bindings: [] })),
      }).success,
    ).toBe(false);
    expect(schema.safeParse({ snapshot, targets: targets.slice(1) }).success).toBe(true);
  });
});
