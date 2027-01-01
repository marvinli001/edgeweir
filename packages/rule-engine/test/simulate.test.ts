import { describe, expect, it } from "vitest";
import {
  evaluateTriState,
  type Phase,
  parseExpression,
  type ReplayRule,
  type ReplaySample,
  simulatePipeline,
} from "../src/index.ts";
import vector from "./replay-vectors.json" with { type: "json" };

const empty: ReplaySample = { values: {}, unavailable: {} };
const rule = (
  kind: string,
  scope: "platform" | "site" = "site",
  condition = "true",
): ReplayRule => ({
  scope,
  id: kind,
  phase: kind === "rate_limit" ? "ratelimit" : "waf-custom",
  expression: parseExpression(condition),
  action: { kind, statusCode: kind === "rate_limit" ? 429 : 403 },
});
const header = 'http.request.headers["x"] eq ""';
describe("offline replay", () => {
  it("02a/02c keeps the original URI, updates the request and runs the response filter after a block", () => {
    const rules = vector.rules.map((r) => ({
      ...r,
      scope: r.scope as ReplayRule["scope"],
      expression: parseExpression(r.condition, r.phase as Phase),
    }));
    const values = {
      "http.request.uri.path": "/a/b",
      "http.request.uri.query": vector.sample.query,
      "http.request.full_uri": "http://test.example/a%2Fb?k=one&k=two",
    };
    const result = simulatePipeline({ values, unavailable: {} }, rules);
    expect(result).toMatchObject({ action: "block", status: 451 });
    expect(result.steps.filter((s) => s.match === true).map((s) => s.ruleId)).toEqual(
      vector.expected,
    );
    expect(result.steps.find((s) => s.ruleId === "allow")?.reason).toBe("terminated");
    expect(values["http.request.uri.path"]).toBe("/a/b");
    expect(simulatePipeline(empty, rules.slice(-1)).steps[0]?.reason).toBe("no_response");
  });
  it("uses the original host and path for bulk redirects after a rewrite", () => {
    const sample = {
      values: { "http.host": "a.test", "http.request.uri.path": "/moved" },
      unavailable: {},
    };
    const rewrite = {
      ...rule("rewrite"),
      phase: "request-transform",
      action: { kind: "rewrite", value: "/old" },
    };
    const bulk = [{ source: "/old", statusCode: 301 }];
    expect(simulatePipeline(sample, [rewrite], { bulk }).action).toBe("continue");
    bulk.push({ source: "a.test/moved", statusCode: 308 });
    expect(simulatePipeline(sample, [rewrite], { bulk })).toMatchObject({
      action: "redirect",
      status: 308,
    });
  });
  it("02a scopes allow and rate skips independently", () => {
    const skip = {
      ...rule("skip"),
      action: { kind: "skip", skip: ["rate_limits", "rules", "crs"] },
    };
    const rate = rule("rate_limit");
    expect(
      simulatePipeline(empty, [rule("allow", "platform"), rule("block", "platform"), rule("close")])
        .action,
    ).toBe("close");
    expect(simulatePipeline(empty, [rule("allow"), rule("block"), rate]).action).toBe("unknown");
    expect(
      simulatePipeline(empty, [skip, rule("block"), rate, rule("rate_limit", "platform")], {
        crs: "block",
      }).action,
    ).toBe("unknown");
    expect(
      simulatePipeline(
        empty,
        [{ ...skip, scope: "platform" }, rate, rule("rate_limit", "platform")],
        { crs: "block" },
      ).action,
    ).toBe("continue");
  });
  it("02a applies config overrides before CC and response filters, without restarting transforms", () => {
    const config = (enabled: boolean) => ({
      ...rule("config"),
      phase: "config",
      action: { kind: "config", ccEnabled: enabled },
    });
    expect(
      simulatePipeline(empty, [rule("block")], { cc: true, assumptions: { cc: "stop" } }),
    ).toMatchObject({ action: "cc", status: 403 });
    expect(
      simulatePipeline(empty, [config(true), config(false), rule("block")], {
        cc: true,
        assumptions: { cc: "stop" },
      }).action,
    ).toBe("block");
    const redirect = {
      ...rule("redirect"),
      phase: "redirect",
      action: { kind: "redirect", value: "/end", statusCode: 302 },
    };
    const result = simulatePipeline(empty, [redirect, rule("block")]);
    expect(result).toMatchObject({ action: "redirect", status: 302 });
    expect(result.steps[1]?.reason).toBe("terminated");
    const before = [{ phase: "maintenance", action: "block", status: 503 }];
    expect(
      simulatePipeline(empty, [{ ...rule("response_header"), phase: "response-transform" }], {
        before,
      }).steps[1]?.reason,
    ).toBe("no_response");
  });
  it("02a keeps the original full URI and exposes rewritten arguments, aliases and response fields", () => {
    const sample = {
      ...empty,
      values: {
        "http.request.full_uri": "http://example.test/a%2Fb?x=1",
        "http.request.uri.query": "x=1&x=2",
        "http.response.code": 200,
      },
    };
    const rules: ReplayRule[] = [
      {
        ...rule("rewrite"),
        phase: "request-transform",
        action: { kind: "rewrite", value: "/b", setQuery: [{ name: "x", value: "a b" }] },
      },
      {
        ...rule("request_header"),
        phase: "request-transform",
        action: { kind: "request_header", header: "user-agent", value: "new" },
      },
      rule(
        "log",
        "site",
        'http.user_agent eq "new" and http.request.uri.args["x"] eq "a%20b" and http.request.full_uri eq "http://example.test/a%2Fb?x=1"',
      ),
      {
        ...rule("response_header"),
        phase: "response-transform",
        action: {
          kind: "response_header",
          header: "content-type",
          value: "text/plain; charset=UTF-8",
        },
      },
      {
        ...rule("compression"),
        phase: "compression",
        expression: parseExpression(
          'http.response.content_type.media_type eq "text/plain"',
          "compression",
        ),
      },
    ];
    expect(simulatePipeline(sample, rules).steps.map((step) => step.match)).toEqual([
      true,
      true,
      true,
      true,
      true,
    ]);
  });
  it("02b propagates missing, disabled, masked and truncated through functions but preserves explicit empties", () => {
    const test = (expr: string) => evaluateTriState(parseExpression(expr), empty);
    expect(test("false and " + header)).toBe(false);
    expect(test("true or " + header)).toBe(true);
    expect(test("not (" + header + ")")).toBe("unknown");
    expect(test("ip.geoip.asnum eq 0")).toBe("unknown");
    expect(test("ssl eq false")).toBe("unknown");
    expect(test('http.request.uri.args["k"] eq ""')).toBe("unknown");
    const values = {
      "http.request.headers.x": "",
      "http.request.body.raw": "{",
      "http.request.headers.content-type": "application/json",
    };
    for (const reason of ["missing", "disabled", "masked", "truncated"] as const) {
      const sample = {
        values,
        unavailable: { "http.request.headers.x": reason, "http.request.body.raw": reason },
      };
      expect(evaluateTriState(parseExpression(header), sample)).toBe("unknown");
      expect(evaluateTriState(parseExpression('json_value("k") eq ""'), sample)).toBe("unknown");
    }
    expect(evaluateTriState(parseExpression(header), { values, unavailable: {} })).toBe(true);
  });
  it("returns a definitive outcome only for converging branches and bounds divergent traces", () => {
    const uncertain = rule("block", "site", header);
    expect(simulatePipeline(empty, [uncertain, rule("block")]).action).toBe("block");
    expect(simulatePipeline(empty, [uncertain, rule("close")]).action).toBe("unknown");
    const result = simulatePipeline(
      empty,
      Array.from({ length: 64 }, () => rule("challenge", "site", header)),
    );
    expect(result).toMatchObject({ action: "unknown", truncated: true, branches: 16 });
    expect(result.steps).toHaveLength(256);
  });
});
