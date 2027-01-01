import type { RuleDto, SimulationInput } from "@edgeweir/contract";
import { siteRuleInput } from "@edgeweir/contract";

type TraceStep = {
  branch: number;
  ruleId?: string;
  phase: string;
  reason?: string;
};

export function candidateFor(row: RuleDto, saved: boolean): SimulationInput["candidate"] {
  const { id, ...fields } = siteRuleInput.parse(row);
  return saved ? { ...fields, id } : fields;
}

const skipped = new Set([
  "not_executed",
  "disabled",
  "terminated",
  "no_response",
  "scope_end",
  "rate_limits",
]);
export function traceRows<T extends TraceStep>(
  before: T[],
  after: T[],
  differences: string[],
  first: string | null,
  only: boolean,
  showSkipped: boolean,
) {
  const changed = new Set(differences);
  const all = new Map<string, { key: string; name: string; left?: T; right?: T }>();
  for (const [side, steps] of [
    ["left", before],
    ["right", after],
  ] as const) {
    const repeats = new Map<string, number>();
    for (const step of steps) {
      const name = step.ruleId ?? step.phase;
      const group = `${step.branch}:${name}`;
      const index = repeats.get(group) ?? 0;
      repeats.set(group, index + 1);
      const key = `${group}:${index}`;
      const pair = all.get(key) ?? { key, name };
      pair[side] = step;
      all.set(key, pair);
    }
  }
  const visible = (step?: T) => step && (showSkipped || !skipped.has(step.reason ?? ""));
  const rows = Array.from(all.values()).filter(
    (r) => (!only || changed.has(r.name)) && (visible(r.left) || visible(r.right)),
  );
  const highlight =
    rows.find((r) => r.name === first && JSON.stringify(r.left) !== JSON.stringify(r.right)) ??
    rows.find((r) => r.name === first);
  return rows.map((r) => ({ ...r, changed: changed.has(r.name), first: r === highlight }));
}
