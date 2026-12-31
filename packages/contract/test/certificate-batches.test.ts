import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { contract, mcpProcedureAllowed } from "../src";

it("accepts OpenAPI pagination strings and bounds certificate batch detail pages", () => {
  const id = randomUUID();
  const { list, get } = contract.certificateBatches;
  expect(list["~orpc"].inputSchema?.parse({ offset: "100" })).toEqual({ offset: 100 });
  const schema = get["~orpc"].inputSchema;
  expect(schema?.parse({ id, offset: "50", limit: "100" })).toEqual({ id, offset: 50, limit: 100 });
  expect(schema?.safeParse({ id, limit: "101" }).success).toBe(false);
  expect(mcpProcedureAllowed("certificateBatches.advance")).toBe(false);
});

it("rejects credentials in batch requests and more than 500 names", () => {
  const input = contract.certificateBatches.preview["~orpc"].inputSchema;
  const row = { name: "www.example.test", line: 1 };
  const form = { siteId: randomUUID(), email: "ops@example.test", items: [row] };
  expect(input?.parse(form)).toMatchObject({ grouping: "perDomain", bind: false });
  expect(input?.safeParse({ ...form, eabHmacKey: "forbidden" }).success).toBe(false);
  expect(input?.safeParse({ ...form, items: Array(501).fill(row) }).success).toBe(false);
});
