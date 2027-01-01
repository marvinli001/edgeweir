import { createHash } from "node:crypto";
import { timestampDate } from "@bufbuild/protobuf/wkt";
import {
  chooseTiers,
  type TierCandidate,
  type TierHopModel,
  validTierGraph,
} from "@edgeweir/config-compiler";
import type { TierPathReport, TierSegment, TierTopology } from "@edgeweir/contract";
import { schema } from "@edgeweir/db";
import type { TierLatency } from "@edgeweir/proto";
import { sql } from "drizzle-orm";
import type { Executor } from "./revisions";

type Probe = (typeof schema.nodeConfigStatus.$inferSelect)["tierProbes"][number];
type Measurement = typeof schema.tierLatency.$inferSelect;
type Candidate = TierPathReport["candidates"][number];

const residence = 600_000;
const digest = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("base64url").slice(0, 24);
export function pathTarget(host: string, port: number, upperNodeId: string, scope: string): Probe {
  const planVersion = digest(["tcp", scope, host, port, upperNodeId]);
  return { id: "q" + planVersion, host, port, upperNodeId, planVersion };
}

export async function recordPathSamples(
  db: Executor,
  nodeId: string,
  targets: Probe[],
  reports: readonly TierLatency[],
  now: number,
) {
  const allowed = new Map(targets.map((t) => [t.id, t]));
  const rows: Measurement[] = [];
  for (const r of reports.slice(0, 64)) {
    const target = allowed.get(r.targetId);
    if (
      !target ||
      target.planVersion !== r.planVersion ||
      target.upperNodeId !== r.upperNodeId ||
      ![4, 6].includes(r.addressFamily) ||
      r.samples.length > 11 ||
      r.attempts !== r.samples.length
    )
      continue;
    if (target.upperNodeId && r.addressFamily !== (target.host.includes(":") ? 6 : 4)) continue;
    const samples = r.samples.map((s) => ({
      at: s.measuredAt ? timestampDate(s.measuredAt).getTime() : 0,
      rttMs: s.rttMs,
    }));
    const last = samples.at(-1);
    if (
      !last ||
      last.at < now - 90_000 ||
      last.at > now ||
      samples.some(
        (s, i) =>
          !Number.isFinite(s.at) ||
          s.rttMs > 3000 ||
          s.at < now - 390_000 ||
          (i > 0 && s.at - (samples[i - 1]?.at ?? 0) < 20_000),
      )
    )
      continue;
    const successes = samples.filter((s) => s.rttMs > 0).length;
    if (
      r.successes !== successes ||
      Math.abs(r.failureRatio - (1 - successes / samples.length)) > 0.00001
    )
      continue;
    rows.push({
      nodeId,
      targetId: r.targetId,
      measuredAt: new Date(last.at),
      rttMs: last.rttMs,
      ok: last.rttMs > 0,
      family: r.addressFamily,
      samples,
    });
    allowed.delete(r.targetId);
  }
  if (!rows.length) return;
  const t = schema.tierLatency;
  await db
    .insert(t)
    .values(rows)
    .onConflictDoUpdate({
      target: [t.nodeId, t.targetId],
      setWhere: sql`excluded.measured_at > ${t.measuredAt}`,
      set: {
        samples: sql`excluded.samples`,
        family: sql`excluded.family`,
        rttMs: sql`excluded.rtt_ms`,
        ok: sql`excluded.ok`,
        measuredAt: sql`excluded.measured_at`,
      },
    });
}

function median(values: number[]) {
  values.sort((a, b) => a - b);
  return (
    ((values[Math.floor(values.length / 2)] ?? 0) +
      (values[Math.floor((values.length - 1) / 2)] ?? 0)) /
    2
  );
}
export const segmentCost = (rtt: number, jitter: number, failure: number) =>
  rtt + 2 * jitter + 500 * failure;
export function segment(
  from: string,
  target: Probe,
  measurement: Pick<Measurement, "family" | "samples"> | undefined,
  now: number,
  supported: boolean,
): TierSegment {
  const all = measurement?.samples ?? [];
  const samples = all.filter((s) => s.at > now - 300_000 && s.at <= now);
  const last = all.at(-1);
  const ok = samples.filter((s) => s.rttMs > 0).map((s) => s.rttMs);
  const jitterMs =
    ok.length > 1 ? median(ok.slice(1).map((r, i) => Math.abs(r - (ok[i] as number)))) : null;
  const smoothedRttMs = ok.length
    ? ok.reduce((a, b) => Math.min(a * 0.75 + b * 0.25, a * 1.2 + 4))
    : null;
  const failureRatio = samples.length ? (samples.length - ok.length) / samples.length : null;
  const missing = !supported
    ? "unsupported"
    : !last
      ? "unknown"
      : last.at > now || now - last.at > 90_000
        ? "stale"
        : samples.length < 5 || !ok.length || jitterMs === null
          ? "insufficient"
          : null;
  return {
    from,
    to: target.upperNodeId || null,
    target: target.id,
    planVersion: target.planVersion,
    family: measurement?.family ?? null,
    sampleType: "tcp",
    measuredAt: last ? new Date(last.at).toISOString() : null,
    samples: samples.map((s) => ({ at: new Date(s.at).toISOString(), rttMs: s.rttMs || null })),
    attempts: samples.length,
    successes: ok.length,
    latencyP50Ms: ok.length ? median(ok) : null,
    jitterMs,
    smoothedRttMs,
    failureRatio,
    missing,
    costMs:
      !missing && smoothedRttMs !== null && jitterMs !== null && failureRatio !== null
        ? segmentCost(smoothedRttMs, jitterMs, failureRatio)
        : null,
  };
}

export type PathState = {
  scope: string;
  version: string;
  at: number;
  eligible: string[];
  cooldown: Record<string, number>;
  streaks: Record<string, number>;
  candidates: Candidate[];
  addresses: string;
  mode: TierPathReport["mode"];
  since: number;
};
type Settings = {
  topology: Exclude<TierTopology, "off">;
  upperNodeIds: readonly string[];
  upperNodeGroupIds: readonly string[];
};
interface PathInput {
  now: number;
  mode: TierPathReport["mode"];
  settings: Settings;
  nodes: TierCandidate[];
  previous: TierHopModel[] | null;
  base: TierHopModel[];
  prior: PathState | null;
  origin: Probe;
  peers: Map<string, Probe>;
  supported: Set<string>;
  measurements: Map<string, Measurement>;
  rtt: (id: string) => number | null;
}
const ids = (h: TierHopModel) => h.uppers.map((u) => u.nodeId);
export const structure = (hops: readonly TierHopModel[]) =>
  JSON.stringify(hops.map((h) => [h.nodeId, ids(h)]));
function pathAddresses(hops: TierHopModel[], peers: Map<string, Probe>) {
  return digest([...new Set(hops.flatMap(ids))].sort().map((id) => peers.get(id)?.id));
}

export function decidePath(input: PathInput) {
  const { nodes, settings, now, mode, origin, peers, previous, supported } = input;
  const scope = digest([
    settings.topology,
    settings.upperNodeIds,
    settings.upperNodeGroupIds,
    origin.id,
  ]);
  const version = digest([
    scope,
    origin.id,
    nodes.map((n) => [n.id, n.regionId, n.groupIds, peers.get(n.id)?.id, supported.has(n.id)]),
  ]);
  const prior = input.prior;
  const same = prior?.version === version && prior.mode === mode;
  const eligible = nodes.filter((n) => n.upper).map((n) => n.id);
  const cooldown: Record<string, number> = {};
  for (const id of eligible) {
    if (prior && !prior.eligible.includes(id)) cooldown[id] = now + residence;
    else if ((prior?.cooldown[id] ?? 0) > now) cooldown[id] = prior?.cooldown[id] ?? 0;
  }
  const newMinute = !same || Math.floor(now / 60000) > Math.floor(prior.at / 60000);
  const consecutive = same && Math.floor(now / 60000) === Math.floor(prior.at / 60000) + 1;
  const failed = previous?.some((h) => ids(h).some((id) => !eligible.includes(id)));
  const active = new Set(nodes.map((n) => n.id));
  const previousValid =
    previous?.length &&
    (!prior || prior.scope === scope) &&
    validTierGraph(previous) &&
    previous.every((h) => active.has(h.nodeId));
  const custom = settings.topology === "custom";
  const named = (n: TierCandidate) =>
    !custom ||
    settings.upperNodeIds.includes(n.id) ||
    n.groupIds.some((g) => settings.upperNodeGroupIds.includes(g));
  const able = nodes.filter((n) => n.upper && named(n));
  const allowed = new Set(able.map((n) => n.id));
  const stable =
    previousValid &&
    !failed &&
    previous.every((h) => ids(h).every((id) => allowed.has(id))) &&
    (prior?.version === version ||
      input.base.every(
        (h) =>
          previous.some((p) => p.nodeId === h.nodeId) ||
          previous.some((p) => ids(p).includes(h.nodeId)),
      )) &&
    (!custom || input.base.map((h) => h.nodeId).join() === previous.map((h) => h.nodeId).join());
  let hops = stable ? previous : input.base;
  if (custom && previousValid) {
    // New or recovered named uppers join behind surviving choices.
    hops = input.base.map((h) => {
      const kept =
        previous.find((p) => p.nodeId === h.nodeId)?.uppers.filter((u) => allowed.has(u.nodeId)) ??
        [];
      return {
        ...h,
        uppers: [
          ...kept,
          ...h.uppers.filter((u) => !kept.some((k) => k.nodeId === u.nodeId)),
        ].slice(0, 3),
      };
    });
  }
  const since =
    !prior || mode !== prior.mode || failed || structure(hops) !== structure(previous ?? [])
      ? now
      : prior.since;
  const streaks: Record<string, number> = {};
  const candidates: Candidate[] = [];
  const targets = new Map<string, Probe[]>();
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const probes = (from: string, to: string | null) => {
    const t = to ? peers.get(to) : origin;
    if (!t) throw new Error("Missing tier endpoint");
    return segment(from, t, input.measurements.get(from + "|" + t.id), now, supported.has(from));
  };
  const route = (from: string, via: string[], current: boolean): Candidate => {
    const chain = [from, ...via];
    const segments = chain.map((n, i) => probes(n, chain[i + 1] ?? null));
    const costMs = segments.some((s) => s.costMs === null)
      ? null
      : segments.reduce((cost, s) => cost + (s.costMs as number), 0);
    const cooldownSeconds = Math.ceil(
      Math.max(0, ...via.map((n) => (cooldown[n] ?? 0) - now)) / 1000,
    );
    const path: Candidate = {
      from,
      via,
      current,
      segments,
      costMs,
      windows: 0,
      cooldownSeconds,
      reason:
        failed && current
          ? "unavailable"
          : costMs === null
            ? "unknown"
            : current
              ? "current"
              : "advantage",
    };
    if (current && costMs === null && !prior && !failed) path.reason = "legacy";
    candidates.push(path);
    return path;
  };
  const trace = (plan: TierHopModel[], from: string) => {
    const first = plan.find((h) => h.nodeId === from)?.uppers[0]?.nodeId;
    if (!first) return [];
    const second = plan.find((h) => h.nodeId === first)?.uppers[0]?.nodeId;
    return second ? [first, second] : [first];
  };
  const suggestions = new Map<
    string,
    { plan: TierHopModel[]; rows: { before: Candidate; after: Candidate }[] }
  >();
  const alternatePlans = new Map<string, TierHopModel[]>();
  const lowers = new Set(hops.map((h) => h.nodeId));
  for (const node of nodes) {
    const from = node.id;
    const current = trace(hops, from);
    const old = route(from, current, true);
    const options = able
      .filter((n) => n.id !== from)
      .sort(
        (a, b) =>
          Number(b.regionId === node.regionId) - Number(a.regionId === node.regionId) ||
          a.id.localeCompare(b.id),
      );
    const head = options.findIndex((n) => n.id === current[0]);
    if (head >= 0) options.splice(head, 1);
    const offset = options.length ? (Math.floor(now / 600000) * 2) % options.length : 0;
    const shortlist = [
      ...new Set([
        ...(current[0] ? [current[0]] : []),
        ...options.slice(offset).map((n) => n.id),
        ...options.slice(0, offset).map((n) => n.id),
      ]),
    ].slice(0, 3);
    const list = [origin];
    if (lowers.has(from)) {
      for (const id of shortlist) {
        const peer = peers.get(id);
        if (!peer) continue;
        if (supported.has(id)) list.push(peer);
        if (id === current[0] && current.length === 1) continue;
        let plan: TierHopModel[];
        if (custom) {
          plan = hops.map((h) =>
            h.nodeId !== from
              ? h
              : {
                  nodeId: from,
                  uppers: [
                    { nodeId: id, rttMs: input.rtt(id), reason: "custom" as const },
                    ...h.uppers.filter((u) => u.nodeId !== id),
                  ].slice(0, 3),
                },
          );
        } else if (alternatePlans.has(id)) {
          plan = alternatePlans.get(id) as TierHopModel[];
        } else {
          const choice = chooseTiers({
            ...settings,
            candidates: nodes,
            rtt: input.rtt,
            preferredUpperId: id,
            previous: hops,
            hold: true,
          });
          plan = choice.hops;
          alternatePlans.set(id, plan);
        }
        const via = trace(plan, from);
        if (
          !via.length ||
          via.at(-1) !== id ||
          via.join() === current.join() ||
          candidates.some((p) => p.from === from && p.via.join() === via.join())
        )
          continue;
        const path = route(from, via, false);
        if (!validTierGraph(plan) || via.some((n) => !byId.get(n)?.upper)) {
          path.reason = "invalid";
          continue;
        }
        if (path.cooldownSeconds) {
          path.reason = "cooldown";
          continue;
        }
        if (old.costMs === null || path.costMs === null) {
          path.reason = "unknown";
          continue;
        }
        const familyMismatch = path.segments[0]?.family !== old.segments[0]?.family;
        if (familyMismatch || path.segments.at(-1)?.family !== old.segments.at(-1)?.family) {
          const end = familyMismatch ? path.segments[0] : path.segments.at(-1);
          if (end) end.missing = "family";
          path.costMs = null;
          path.reason = "unknown";
          continue;
        }
        const key = structure(plan);
        const suggestion = suggestions.get(key) ?? { plan, rows: [] };
        suggestion.rows.push({ before: old, after: path });
        suggestions.set(key, suggestion);
      }
    }
    if (supported.has(from)) targets.set(from, list);
  }
  if (!newMinute && same && !failed && structure(hops) === structure(previous ?? [])) {
    return { state: prior, hops, targets };
  }
  let bestGain = 0;
  let winner: { plan: TierHopModel[]; rows: { before: Candidate; after: Candidate }[] } | undefined;
  for (const [key, s] of suggestions) {
    const before = s.rows.reduce((v, r) => v + (r.before.costMs as number), 0) / s.rows.length;
    const after = s.rows.reduce((v, r) => v + (r.after.costMs as number), 0) / s.rows.length;
    if (before <= after * 1.35 + 10) continue;
    const k = digest([
      key,
      s.rows.map((r) => [
        r.before.from,
        ...r.before.segments.map((t) => t.family),
        ...r.after.segments.map((t) => t.family),
      ]),
    ]);
    const count = consecutive ? (prior.streaks[k] ?? 0) + 1 : 1;
    streaks[k] = Math.min(3, count);
    for (const { after: p } of s.rows) {
      p.windows = streaks[k];
      p.reason = now - since < residence ? "residence" : count < 3 ? "windows" : "suggest";
    }
    if (newMinute && now - since >= residence && count >= 3 && before - after > bestGain) {
      bestGain = before - after;
      winner = s;
    }
  }
  const switched = mode === "auto" && !!winner;
  if (winner && switched) {
    hops = winner.plan;
    for (const p of candidates) {
      p.current = trace(hops, p.from).join() === p.via.join();
      if (!p.current && p.reason === "current") p.reason = "advantage";
    }
    for (const node of nodes)
      if (!candidates.some((p) => p.from === node.id && p.current))
        route(node.id, trace(hops, node.id), true);
    for (const { after } of winner.rows) after.reason = "switch";
  }
  const state: PathState = {
    scope,
    version,
    at: newMinute ? now : prior.at,
    mode,
    eligible,
    cooldown,
    streaks: switched ? {} : streaks,
    candidates,
    addresses: pathAddresses(hops, peers),
    since: switched ? now : since,
  };
  return { state, hops, targets };
}
