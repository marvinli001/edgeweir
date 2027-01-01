import { chooseTiers } from "@edgeweir/config-compiler";
import { describe, expect, it } from "vitest";
import {
  decidePath,
  type PathState,
  pathTarget,
  segment,
  segmentCost,
} from "../../src/server/services/tier-path";

const t = 1800000000000;
const nodes = ["entry", "a", "b"].map((id) => ({
  id,
  upper: id !== "entry",
  regionId: null,
  groupIds: [],
}));
const origin = pathTarget("origin.test", 443, "", "pool");
const peers = new Map([
  ["a", pathTarget("192.0.2.1", 8444, "a", "cluster")],
  ["b", pathTarget("192.0.2.2", 8444, "b", "cluster")],
]);
const series = (rttMs: number, now: number) =>
  Array.from({ length: 6 }, (_, i) => ({ at: now - (5 - i) * 30000, rttMs }));
function run(
  minute: number,
  prior: PathState | null,
  a: number,
  mode: "observe" | "auto" = "auto",
  family = 4,
  topology: "smart" | "generic" | "custom" | "regional" = "custom",
) {
  const now = t + minute * 60000;
  const settings = { topology, upperNodeIds: ["a", "b"], upperNodeGroupIds: [] };
  const rtt = (id: string) => (id === "a" ? 12 : 15);
  const base = chooseTiers({ ...settings, candidates: nodes, rtt }).hops;
  const measurements = new Map();
  for (const [from, target, ms] of [
    ["entry", peers.get("a"), a - 24],
    ["entry", peers.get("b"), 20],
    ["a", origin, 24],
    ["b", origin, 20],
  ] as const)
    measurements.set(from + "|" + target?.id, {
      samples: series(ms, now),
      family: from === "b" ? family : 4,
    });
  return decidePath({
    now,
    mode,
    settings,
    nodes,
    previous: base,
    base,
    prior,
    origin,
    peers,
    supported: new Set(nodes.map((n) => n.id)),
    measurements,
    rtt,
  });
}
describe("directed TCP paths", () => {
  it("replays 56 vs 40, including the failure penalty", () => {
    expect(segmentCost(12, 2, 0) + segmentCost(24, 3, 0.02)).toBe(56);
    expect(segmentCost(20, 1, 0) + segmentCost(16, 1, 0)).toBe(40);
    const first = run(0, null, 56);
    expect(run(11, first.state, 56).state.streaks).toEqual({});
    expect(run(11, first.state, 40).hops).toEqual(first.hops);
    expect(
      run(11, first.state, 78, "auto", 6).state.candidates.find((p) => !p.current)?.costMs,
    ).toBeNull();
  });
  it.each(["generic", "smart", "custom", "regional"] as const)(
    "holds for ten minutes and three distinct winning windows in %s",
    (topology) => {
      let result = run(0, null, 78, "auto", 4, topology);
      for (const i of [1, 2, 3, 8, 9, 9]) {
        result = run(i, result.state, 78, "auto", 4, topology);
        expect(result.hops.find((h) => h.nodeId === "entry")?.uppers[0]?.nodeId).toBe("a");
      }
      const last = run(10, result.state, 78, "auto", 4, topology);
      expect(last.hops.find((h) => h.nodeId === "entry")?.uppers[0]?.nodeId).toBe("b");
      expect(run(10, result.state, 78, "auto", 4, topology)).toEqual(last);
    },
  );
  it("observes without moving and resets interrupted advantages", () => {
    let r = run(0, null, 78, "observe");
    for (const minute of [9, 10, 11]) r = run(minute, r.state, 78, "observe");
    expect(r.hops[0]?.uppers[0]?.nodeId).toBe("a");
    expect(r.state.candidates.some((p) => p.reason === "suggest")).toBe(true);
    expect(
      run(13, r.state, 78, "observe").state.candidates.some((p) => p.reason === "suggest"),
    ).toBe(false);
  });
  it("bounds and rotates the scoped shortlist, including a regional hop", () => {
    const all = [
      ...nodes,
      ...Array.from({ length: 8 }, (_, i) => ({
        id: "extra" + i,
        regionId: null,
        groupIds: [],
        upper: true,
      })),
    ];
    const settings = {
      topology: "custom" as const,
      upperNodeIds: all.slice(1, -1).map((n) => n.id),
      upperNodeGroupIds: [],
    };
    const rtt = () => 10;
    const base = chooseTiers({ candidates: all, rtt, ...settings }).hops;
    const input = {
      mode: "observe" as const,
      settings,
      nodes: all,
      base,
      previous: base,
      prior: null,
      origin,
      rtt,
      peers: new Map(
        all.map((n, i) => [n.id, pathTarget("192.0.2." + (i + 1), 8444, n.id, "cluster")]),
      ),
      supported: new Set(all.map((n) => n.id)),
      measurements: new Map(),
    };
    const list = (now: number) =>
      decidePath({ ...input, now })
        .targets.get("entry")
        ?.filter((v) => v.upperNodeId)
        .map((v) => v.upperNodeId);
    expect(list(t)).toHaveLength(3);
    expect(list(t)).not.toContain("extra7");
    expect(list(t + 600000)).not.toEqual(list(t));
    const regional = nodes.map((n) => ({ ...n, regionId: n.id === "b" ? "west" : "east" }));
    const regionSettings = { ...settings, topology: "regional" as const };
    const plan = chooseTiers({
      ...regionSettings,
      candidates: regional,
      rtt,
      preferredUpperId: "b",
    }).hops;
    const regionalPath = decidePath({
      ...input,
      settings: regionSettings,
      now: t,
      nodes: regional,
      previous: plan,
      base: plan,
    });
    expect(
      regionalPath.state.candidates.find((p) => p.current && p.from === "entry")?.segments,
    ).toHaveLength(3);
  });
  it("timeouts never enter RTT, expired or missing segments have no cost", () => {
    const m = { family: 4, samples: series(20, t) };
    m.samples[1] = { at: t - 120000, rttMs: 0 };
    m.samples[2] = { at: t - 90000, rttMs: 24 };
    expect(segment("a", origin, m, t, true)).toMatchObject({
      successes: 5,
      attempts: 6,
      failureRatio: 1 / 6,
      latencyP50Ms: 20,
      jitterMs: 2,
    });
    expect(segment("a", origin, m, t + 90001, true)).toMatchObject({
      missing: "stale",
      costMs: null,
    });
    expect(segment("a", origin, undefined, t, true).costMs).toBeNull();
    expect(segment("a", origin, { family: 4, samples: series(0, t) }, t, true).costMs).toBeNull();
  });
});
