import type { ActionIr } from "./actions.ts";
import { toBytes, urlEncodeBytes } from "./bytes.ts";
import { mediaType, pathExtension } from "./cache-conditions.ts";
import { evaluateHeaderValue, evaluateValue } from "./evaluate.ts";
import { type Expression, ExpressionError, phases } from "./model.ts";
import {
  type Evidence,
  evaluateTriState,
  inputs,
  type ReplaySample,
  type Truth,
} from "./tri-state.ts";

type Scope = "platform" | "site";
export interface ReplayRule {
  id: string;
  phase: string;
  scope: Scope;
  expression: Expression;
  action: ActionIr;
  enabled?: boolean;
}
export interface ReplayStep {
  phase: string;
  scope?: Scope;
  ruleId?: string;
  branch: number;
  match?: Truth;
  action: string;
  reason?: string;
  fields?: Evidence;
  changes?: string[];
  status?: number;
}
export interface ReplayOptions {
  lists?: Record<string, string[]>;
  before?: { phase: string; action: string; status?: number; reason?: string }[];
  httpsStatus?: number;
  bulk?: { source: string; statusCode: number }[];
  exempt?: boolean;
  forceHttps?: boolean;
  underAttack?: boolean;
  cc?: boolean;
  crs?: string;
  extensions?: boolean;
  aiCrawl?: boolean;
  bodyLimit?: number;
  assumptions?: Record<string, "pass" | "stop">;
  single?: boolean;
  maxSteps?: number;
}
interface Branch extends ReplaySample {
  id: number;
  stop?: string;
  status?: number;
  skipGroup?: string;
  skipRate?: Scope;
  exempt?: boolean;
  skipCrs?: boolean;
  noPolicy?: boolean;
  crs?: string;
  forceHttps?: boolean;
  underAttack?: boolean;
  cc?: boolean;
  bodyLimit?: number;
}

const path = "http.request.uri.path";
const query = "http.request.uri.query";
const uri = "http.request.uri";
const response = "http.response.code";

function write(b: Branch, key: string, value: string | undefined, step: ReplayStep) {
  step.changes ??= [];
  step.changes.push(key);
  if (value === undefined) {
    delete b.values[key];
    b.unavailable[key] = "missing";
  } else {
    b.values[key] = value;
    delete b.unavailable[key];
  }
}

function transform(b: Branch, a: ActionIr, step: ReplayStep) {
  const computed = (e: Expression, header = false) => {
    step.fields ??= {};
    const values = inputs(e, b, step.fields);
    if (!values) return undefined;
    return header ? evaluateHeaderValue(e, values) : evaluateValue(e, values);
  };
  if (a.kind === "request_header" || a.kind === "response_header") {
    const request = a.kind === "request_header";
    const key = `http.${request ? "request" : "response"}.headers.${a.header}`;
    let value = a.remove ? "" : a.target ? computed(a.target, true) : a.value;
    if (value === null) {
      step.reason = "invalid_header";
      return;
    }
    if (a.append && !a.remove) {
      const previous = b.values[key];
      if (previous === undefined || value === undefined) value = undefined;
      else if (previous !== "") value = `${previous}, ${value}`;
    }
    write(b, key, value, step);
    if (request && (a.header === "user-agent" || a.header === "referer"))
      write(b, a.header === "referer" ? "http.referer" : "http.user_agent", value, step);
    if (!request && a.header === "content-type")
      write(
        b,
        "http.response.content_type.media_type",
        value === undefined ? undefined : mediaType(value),
        step,
      );
    return;
  }
  const target = a.target ? computed(a.target) : a.value;
  if (
    !target ||
    (a.kind === "rewrite" && (!/^\/(?!\/)/.test(target) || /[?#\\\p{Cc}]/u.test(target))) ||
    (a.kind === "redirect" &&
      (!/^(?:\/(?!\/)|https?:\/\/[^/?#@]+(?:[/?#]|$))/i.test(target) ||
        /[\s\\\p{Cc}]/u.test(target)))
  ) {
    step.reason = "unknown_or_invalid_target";
    b.stop = "unknown";
    return;
  }
  let args = a.preserveQuery === false ? "" : (b.values[query] as string | undefined);
  const set = a.setQuery ?? [];
  if (set.length || a.removeQuery?.length) {
    const drop = new Set([...(a.removeQuery ?? []), ...set.map((p) => p.name)]);
    const kept = args?.split("&").filter((x) => x && !drop.has(x.split("=", 1)[0] ?? ""));
    for (const p of set) {
      const value = p.expression ? computed(p.expression) : p.value;
      if (value == null) {
        step.reason = "unknown_query";
        b.stop = "unknown";
        return;
      }
      kept?.push(p.name + "=" + urlEncodeBytes(toBytes(value)));
    }
    args = kept?.join("&");
  }
  if (a.kind === "redirect") {
    b.stop = "redirect";
    b.status = a.statusCode;
    return;
  }
  write(b, path, target, step);
  write(b, path + ".extension", pathExtension(target), step);
  const unavailable = b.unavailable[query];
  write(b, query, args, step);
  if (args === undefined && unavailable) b.unavailable[query] = unavailable;
  // full_uri is the original URI even after ngx.req.set_uri(path, false).
  write(b, uri, args === undefined ? undefined : target + (args ? "?" + args : ""), step);
}

export function simulatePipeline(
  sample: ReplaySample,
  rules: ReplayRule[],
  options: ReplayOptions = {},
) {
  const steps: ReplayStep[] = [];
  let truncated = false;
  const emit = (step: ReplayStep) => {
    if (steps.length < Math.min(256, options.maxSteps ?? 256)) steps.push(step);
    else truncated = true;
  };
  const initial: Branch = {
    ...sample,
    values: { ...sample.values },
    unavailable: { ...sample.unavailable },
    id: 0,
    exempt: options.exempt,
    crs: options.crs,
    forceHttps: options.forceHttps,
    cc: options.cc,
    underAttack: options.underAttack,
    bodyLimit: options.bodyLimit,
  };
  if (options.single) {
    const rule = rules[0];
    const fields: Evidence = {};
    const match = rule
      ? evaluateTriState(rule.expression, initial, options.lists, fields)
      : "unknown";
    if (rule)
      emit({
        phase: rule.phase,
        ruleId: rule.id,
        scope: rule.scope,
        branch: 0,
        match,
        fields,
        action: rule.action.kind,
      });
    return { action: rule ? String(match) : "disabled", steps, truncated, branches: 1 };
  }
  const branches = [initial];
  function finish(b: Branch, action: string, status?: number) {
    b.stop = action;
    b.status = status;
    if (status !== undefined) {
      for (const key of Object.keys(b.values))
        if (key.startsWith("http.response.")) delete b.values[key];
      b.values[response] = status;
      b.values["http.response.cache_status"] = "";
    }
  }
  // An unknown dynamic check can stop here or continue. Never contact the
  // service that owns the counter, pass, verdict or credentials.
  function dynamic(b: Branch, phase: string, step?: ReplayStep, status?: number) {
    const assumed = options.assumptions?.[phase];
    const detail = step ?? { phase, action: phase, branch: b.id };
    detail.reason = assumed ? "assumed_" + assumed : "dynamic";
    if (!step) emit(detail);
    if (assumed === "stop") finish(b, phase, status);
    else if (!assumed) fork(b, detail, (copy) => finish(copy, phase, status));
  }
  function fork(b: Branch, step: ReplayStep, apply: (copy: Branch) => void) {
    if (branches.length >= 16) {
      truncated = true;
      step.reason = "branch_limit";
      finish(b, "unknown");
      return;
    }
    const copy = {
      ...b,
      id: branches.length,
      values: { ...b.values },
      unavailable: { ...b.unavailable },
    };
    branches.push(copy);
    emit({
      phase: step.phase,
      branch: copy.id,
      ruleId: step.ruleId,
      scope: step.scope,
      action: step.action,
      reason: "fork_from_" + b.id,
    });
    apply(copy);
  }
  for (const gate of options.before ?? []) {
    if (initial.stop) break;
    if (gate.action === "dynamic") dynamic(initial, gate.phase, undefined, gate.status);
    else {
      emit({ ...gate, branch: 0 });
      if (gate.action !== "pass") {
        initial.noPolicy = ["maintenance", "admission", "reserved"].includes(gate.phase);
        finish(initial, gate.action, gate.status);
      }
    }
  }
  function apply(b: Branch, rule: ReplayRule, step: ReplayStep) {
    const a = rule.action;
    switch (a.kind) {
      case "allow":
        b.exempt = true;
        b.skipGroup = rule.scope;
        break;
      case "skip":
        for (const target of a.skip ?? []) {
          if (target === "rules") b.skipGroup = rule.scope;
          if (target === "rate_limits" && b.skipRate !== "platform") b.skipRate = rule.scope;
          if (target === "crs") b.skipCrs = true;
          if (target === "challenges") b.exempt = true;
        }
        step.changes = a.skip;
        break;
      case "block":
      case "respond":
        finish(b, a.kind, a.statusCode);
        break;
      case "close":
        finish(b, "close", 444);
        break;
      case "ban":
        finish(b, "ban", 403);
        break;
      case "challenge":
      case "rate_limit":
        dynamic(b, a.kind, step, a.statusCode);
        break;
      case "config":
        b.forceHttps = a.forceHttps ?? b.forceHttps;
        b.underAttack = a.underAttack ?? b.underAttack;
        b.cc = a.ccEnabled ?? b.cc;
        if (a.crs) b.crs = a.crs;
        if (a.requestBodyLimit !== undefined) b.bodyLimit = Number(a.requestBodyLimit);
        break;
      case "rewrite":
      case "redirect":
      case "request_header":
      case "response_header":
        try {
          transform(b, a, step);
        } catch (error) {
          if (!(error instanceof ExpressionError)) throw error;
          finish(b, "unknown");
          step.reason = "value_error";
        }
        if (a.kind === "redirect" && b.status) finish(b, "redirect", b.status);
        break;
    }
  }
  for (const phase of phases) {
    const filter = phase === "response-transform" || phase === "compression";
    for (const scope of ["platform", "site"] as const) {
      for (const b of branches) b.skipGroup = undefined;
      for (const rule of rules) {
        if (rule.phase !== phase || rule.scope !== scope) continue;
        for (const b of [...branches]) {
          const { kind, statusCode } = rule.action;
          const step: ReplayStep = { phase, scope, ruleId: rule.id, action: kind, branch: b.id };
          if (statusCode) step.status = statusCode;
          emit(step);
          if (rule.enabled === false) step.reason = "disabled";
          else if (
            filter
              ? b.noPolicy ||
                b.stop === "close" ||
                b.stop === "unknown" ||
                (b.stop ? !b.status : b.values[response] === undefined)
              : b.stop
          )
            step.reason = filter ? "no_response" : "terminated";
          else if (b.skipGroup === scope) step.reason = "scope_end";
          else if (kind === "rate_limit" && (b.skipRate === "platform" || b.skipRate === scope))
            step.reason = "rate_limits";
          else {
            step.fields = {};
            step.match = evaluateTriState(rule.expression, b, options.lists, step.fields);
            if (step.match === true) apply(b, rule, step);
            else if (step.match === "unknown" && kind !== "log")
              fork(b, step, (copy) => apply(copy, rule, step));
          }
        }
      }
    }
    if (phase === "redirect" && options.bulk?.length) {
      for (const b of branches) {
        if (b.stop) continue;
        // The node looks up bulk redirects against the original request, before rewrites.
        const host = sample.values["http.host"],
          p = sample.values[path];
        if (!host || !p) {
          dynamic(b, "bulk_redirect");
          continue;
        }
        const hit =
          options.bulk.find((r) => r.source === String(host) + p) ??
          options.bulk.find((r) => r.source === p);
        if (hit) {
          emit({ phase, action: "redirect", reason: "bulk", branch: b.id, status: hit.statusCode });
          finish(b, "redirect", hit.statusCode);
        }
      }
    }
    if (phase === "origin")
      for (const b of [...branches]) {
        // CC runs after policy.access, before the router uses even a terminal verdict.
        if (
          options.cc &&
          b.cc &&
          !b.exempt &&
          !b.noPolicy &&
          !["admission", "bans", "extension", "unknown"].includes(b.stop ?? "")
        )
          dynamic(b, "cc", undefined, 403);
        if (b.stop) continue;
        if (b.forceHttps && b.values.ssl !== true && options.httpsStatus !== 0) {
          if (b.values.ssl === false && options.httpsStatus) {
            const status = options.httpsStatus;
            const action = status === 503 ? "unavailable" : "redirect";
            emit({ phase: "https_redirect", branch: b.id, action, status });
            finish(b, action, status);
          } else dynamic(b, "https_redirect");
        }
        if (!b.stop && !b.exempt && options.aiCrawl) dynamic(b, "ai_crawl");
        if (!b.stop && !b.exempt && ((options.cc && b.cc) || b.underAttack))
          dynamic(b, "protection");
        if (!b.stop && options.extensions) dynamic(b, "extension_late");
        if (!b.stop && b.bodyLimit) {
          const size = b.values["http.request.body.size"];
          if (size === undefined) dynamic(b, "body_limit", undefined, 413);
          else if (Number(size) > b.bodyLimit) {
            finish(b, "body_limit", 413);
            emit({ phase: "body_limit", action: "block", status: 413, branch: b.id });
          }
        }
        if (!b.stop && options.crs) {
          if (!b.skipCrs && b.crs === "block") dynamic(b, "crs", undefined, 403);
          else
            emit({
              phase: "crs",
              action: b.skipCrs ? "skip" : (b.crs ?? "off"),
              branch: b.id,
              reason: "not_executed",
            });
        }
      }
  }
  const same = branches.every((b) => b.stop === initial.stop && b.status === initial.status);
  return {
    action: same ? (initial.stop ?? "continue") : "unknown",
    status: same ? initial.status : undefined,
    steps,
    truncated,
    branches: branches.length,
  };
}
