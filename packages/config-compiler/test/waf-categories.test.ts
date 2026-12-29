import {
  type CategoryPolicy,
  WAF_CATALOG_VERSION,
  WAF_CATEGORY_FEATURE,
  WAF_OBSERVE_FEATURE,
} from "@edgeweir/contract";
import { expect, it } from "vitest";
import { compileNodeConfig, encodeNodeConfig } from "../src/index";
import { v0290Models, v0290Waf } from "./v0290-models";

function compile(overrides?: CategoryPolicy["overrides"], catalogVersion = WAF_CATALOG_VERSION) {
  const input = v0290Models();
  const first = input.sites[0];
  if (!first) throw new Error("site missing");
  first.waf = {
    ...v0290Waf(),
    paranoiaLevel: 3,
    ...(overrides ? { categoryPolicy: { catalogVersion, overrides } } : {}),
  };
  return compileNodeConfig(input, 7n);
}

it("03a/d keeps legacy PL3 and exclusion wire bytes with no overrides", () => {
  expect(encodeNodeConfig(compile({}))).toEqual(encodeNodeConfig(compile()));
  expect(compile({}).requiredFeatures).not.toContain(WAF_CATEGORY_FEATURE);
});
it("03b orders only explicit overrides and gates observation separately", () => {
  const config = compile({ xss: "standard", sqli: "observe" });
  expect(config.sites[0]?.waf).toMatchObject({
    paranoiaLevel: 3,
    categoryPolicy: {
      catalogVersion: WAF_CATALOG_VERSION,
      overrides: [
        { category: "sqli", mode: "observe" },
        { category: "xss", mode: "standard" },
      ],
    },
  });
  expect(config.sites[1]?.waf).toBeUndefined();
  expect(config.requiredFeatures).toEqual(
    expect.arrayContaining(["modsecurity-v1", "waf-v2", WAF_CATEGORY_FEATURE, WAF_OBSERVE_FEATURE]),
  );
  expect(compile({ sqli: "observe", xss: "standard" }).contentHash).toBe(config.contentHash);
  expect(compile({ sqli: "strict" }).requiredFeatures).not.toContain(WAF_OBSERVE_FEATURE);
});
it("03c rejects catalog drift", () => {
  expect(() => compile({ xss: "strict" }, "old")).toThrow("Unknown WAF catalog");
});
