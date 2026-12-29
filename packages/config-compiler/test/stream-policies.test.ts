import {
  API_SECURITY_DEFAULTS,
  STREAM_POLICIES_FEATURE,
  type StreamPolicy,
} from "@edgeweir/contract";
import { parseExpression } from "@edgeweir/rule-engine";
import { describe, expect, it } from "vitest";
import {
  applyNodeConfigDiff,
  compileNodeConfig,
  diffNodeConfig,
  encodeNodeConfig,
  type SiteModel,
  StreamPolicyConflict,
} from "../src/index";
import { site } from "./v0230-models";

const policy: StreamPolicy = {
  host: "chat.test",
  pathPrefix: "/events",
  methods: ["POST", "GET"],
  requestBuffering: true,
  responseBuffering: false,
  bypassCache: true,
  idleTimeoutSeconds: 120,
};
const model = (streamPolicies?: StreamPolicy[], extra: Partial<SiteModel> = {}) => {
  const base = site("chat", extra);
  base.originPool.streamPolicies = streamPolicies;
  return base;
};
const compile = (s: SiteModel, revision = 1n) =>
  compileNodeConfig({ clusterId: "c", sites: [s] }, revision);
describe("stream-policies-v1", () => {
  it("04d preserves old bytes and clears both policy and requirement in a delta", () => {
    const old = compile(model());
    expect(encodeNodeConfig(compile(model([])))).toEqual(encodeNodeConfig(old));
    const live = compile(model([policy]), 2n);
    expect(live.requiredFeatures).toEqual([STREAM_POLICIES_FEATURE]);
    expect(live.sites[0]?.originPool?.streamPolicies[0]).toMatchObject({
      ...policy,
      methods: ["GET", "POST"],
    });
    expect(live.contentHash).toBe(
      compile(model([{ ...policy, methods: ["GET", "POST"] }])).contentHash,
    );
    const cleared = compile(model([]), 3n);
    expect(cleared.contentHash).toBe(old.contentHash);
    for (const [a, b] of [
      [old, live],
      [live, cleared],
    ] as const)
      expect(encodeNodeConfig(applyNodeConfigDiff(a, diffNodeConfig(a, b)))).toEqual(
        encodeNodeConfig(b),
      );
  });
  it("04b keeps WAF with AI responses and rejects unbuffered uploads against platform body rules", () => {
    const waf = {
      mode: "block" as const,
      paranoiaLevel: 1,
      anomalyThreshold: 5,
      requestBodyLimit: 1024,
      exclusions: [],
    };
    expect(compile(model([policy], { waf })).sites[0]?.waf?.requestBodyLimit).toBe(1024);
    const upload = { ...policy, requestBuffering: false };
    expect(() => compile(model([upload], { waf }))).toThrow(StreamPolicyConflict);
    expect(() =>
      compileNodeConfig(
        {
          clusterId: "c",
          sites: [model([upload])],
          platformRules: [
            {
              id: "form",
              phase: "waf-custom",
              expression: parseExpression('form_value("x") eq "a"', "waf-custom"),
              action: { kind: "block", statusCode: 403 },
            },
          ],
        },
        1n,
      ),
    ).toThrow(StreamPolicyConflict);
    const apiSecurity = structuredClone(API_SECURITY_DEFAULTS);
    apiSecurity.graphql.mode = "observe";
    apiSecurity.graphql.pathPrefixes = ["/events/{id}"];
    expect(() => compile(model([upload], { apiSecurity }))).toThrow(StreamPolicyConflict);
    expect(
      compile(model([{ ...upload, pathPrefix: "/other" }], { apiSecurity })).sites,
    ).toHaveLength(1);
  });
  it("04c keeps distinct static cache rules, rejects potentially shared GET responses", () => {
    const cache = {
      id: "static",
      priority: 10,
      pathPrefixes: ["/static"],
      extensions: [],
      expression: "",
      action: "cache" as const,
      edgeTtlSeconds: 60,
      originCacheControl: "respect" as const,
    };
    const cached = (p: StreamPolicy, prefix: string) =>
      compile(model([p], { cacheRules: [{ ...cache, pathPrefixes: [prefix] }] }));
    expect(cached(policy, "/static").sites[0]?.cacheRules).toHaveLength(1);
    expect(() => cached(policy, "/events/feed")).toThrow(StreamPolicyConflict);
    expect(() => cached(policy, "/")).toThrow(StreamPolicyConflict);
    expect(cached({ ...policy, methods: ["POST"] }, "/").sites).toHaveLength(1);
  });
});
