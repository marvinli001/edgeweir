import { describe, expect, it } from "vitest";
import { diagnosticInput, mcpProcedureAllowed } from "../src";

const input = { id: crypto.randomUUID(), host: "www.example.test" };
describe("site diagnostics", () => {
  it("defaults to passive and requires confirmation for active probes", () => {
    expect(diagnosticInput.parse(input)).toMatchObject({
      mode: "passive",
      range: 15,
      families: ["ipv4", "ipv6"],
    });
    expect(diagnosticInput.safeParse({ ...input, mode: "active" }).success).toBe(false);
    expect(
      diagnosticInput.safeParse({ ...input, mode: "active", confirmRun: crypto.randomUUID() })
        .success,
    ).toBe(true);
  });
  it.each([
    { url: "https://example.test" },
    { ip: "127.0.0.1" },
    { headers: {} },
    { body: "x" },
    { port: 443 },
    { path: "/buy" },
    { range: 1441 },
    { requestRef: "a", requestId: "b" },
  ])("refuses %j", (fields) => {
    expect(diagnosticInput.safeParse({ ...input, ...fields }).success).toBe(false);
  });
  it("excludes every operation from MCP", () => {
    for (const op of ["diagnose", "diagnostic", "cancelDiagnostic"])
      expect(mcpProcedureAllowed(`sites.${op}`)).toBe(false);
  });
});
