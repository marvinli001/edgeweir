import type { DefenseSettings } from "@edgeweir/contract";
import type { schema } from "@edgeweir/db";

type Sample = Pick<
  typeof schema.defenseBucket.$inferSelect,
  "nodeId" | "boot" | "start" | "counts" | "fault" | "missing"
>;
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

function aggregate(samples: Sample[], start: number, end: number) {
  const nodes = new Map<
    string,
    { boot: string; slots: Set<number>; values: Map<string, number>; valid: boolean }
  >();
  let fault = "",
    missing = 0;
  for (const s of samples) {
    if (s.start < start || s.start >= end) continue;
    const n = nodes.get(s.nodeId) ?? {
      boot: s.boot,
      valid: true,
      slots: new Set<number>(),
      values: new Map<string, number>(),
    };
    if (s.fault || n.boot !== s.boot) n.valid = false;
    fault ||= s.fault || (n.boot !== s.boot ? "restart" : "");
    if (n.slots.has(s.start)) continue;
    n.slots.add(s.start);
    missing += s.missing;
    for (const [key, count] of Object.entries(s.counts))
      n.values.set(key, (n.values.get(key) ?? 0) + count);
    nodes.set(s.nodeId, n);
  }
  const valid = [...nodes.values()].filter((n) => n.valid && n.slots.size === (end - start) / 5);
  const counts = new Map<string, number[]>();
  for (const node of valid) {
    for (const [key, n] of node.values) {
      const values = counts.get(key) ?? [];
      values.push(n);
      counts.set(key, values);
    }
  }
  return { counts, received: valid.length, fault, missing };
}

// Only complete node windows contribute. Missing peers cannot reduce a proven lower bound.
export function evaluateDefense(
  s: DefenseSettings,
  samples: Sample[],
  expected: number,
  end: number,
) {
  const windows = Array.from({ length: s.consecutive }, (_, i) =>
    aggregate(samples, end - (i + 1) * s.windowSeconds, end - i * s.windowSeconds),
  );
  const latest = windows[0];
  if (!latest) throw new Error("no defense window");
  const floor = Math.max(s.minNodes, Math.ceil((expected * s.coverage) / 100));
  const qualifies = (values: number[]) =>
    sum(values) >= s.threshold && values.filter((n) => n > 0).length >= s.minNodes;
  const contributionsOf = (values: number[]) =>
    values.concat(new Array<number>(latest.received - values.length).fill(0));
  const results = [];
  let qualified = false;
  let peak = "",
    max = -1;
  for (const [key, values] of latest.counts) {
    const total = sum(values);
    if ((qualifies(values) && !qualified) || (qualifies(values) === qualified && total > max)) {
      qualified = qualifies(values);
      peak = key;
      max = total;
    }
    if (latest.fault || latest.received < floor || !qualifies(values)) continue;
    if (
      windows.every((w) => !w.fault && w.received >= floor && qualifies(w.counts.get(key) ?? []))
    ) {
      results.push({
        value: key,
        contributions: contributionsOf(values),
        reason: "threshold",
        missing: latest.missing,
      });
    }
  }
  if (results.length) return results;
  const contributions = contributionsOf(latest.counts.get(peak) ?? []);
  const reason =
    latest.fault ||
    (latest.received < floor || latest.received < expected
      ? "incomplete"
      : max < s.threshold
        ? "below"
        : !qualifies(contributions)
          ? "contributors"
          : "consecutive");
  return [{ value: peak, contributions, reason, missing: latest.missing }];
}
