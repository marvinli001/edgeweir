import { ruleDto } from "@edgeweir/contract";
import { expect, it } from "vitest";
import { candidateFor, traceRows } from "../../src/web/lib/replay";

it("keeps the current rule identity and omits a new draft's browser ID", () => {
  const rule = ruleDto.parse({
    name: "Test",
    id: "00000000-0000-4000-8000-000000000001",
    action: { kind: "block", statusCode: 403 },
    phase: "waf-custom",
    expression: "true",
    enabled: true,
  });
  expect(candidateFor(rule, true)).toMatchObject({ id: rule.id });
  expect(candidateFor(rule, false)).not.toHaveProperty("id");
  expect(rule.id).toBeTruthy();
});
it("aligns branches, retains repeated phases and highlights only the first differing branch", () => {
  const step = { phase: "waf-custom", ruleId: "a", branch: 0, match: true };
  const fork = { ...step, branch: 1 };
  const skipped = { ...step, ruleId: "b", reason: "terminated" };
  const current = [step, fork, skipped],
    draft = [step, { ...fork, match: "unknown" }, skipped];
  const rows = traceRows(current, draft, ["a"], "a", true, false);
  expect(rows.map((r) => r.first)).toEqual([false, true]);
  expect(traceRows(current, draft, [], null, false, true)).toHaveLength(3);
  expect(traceRows([step, step], [], [], null, false, false)).toHaveLength(2);
  expect(traceRows([skipped], [], [], null, false, false)).toHaveLength(0);
});
