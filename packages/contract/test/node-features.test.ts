import { describe, expect, it } from "vitest";
import { geoRuleRequirements, nodeSupportsFeature, ruleInput, siteFeatures } from "../src/index";

describe("GeoIP feature contract", () => {
  it("accepts older feature responses and exposes separate availability", () => {
    const geo = siteFeatures.pick({ geoCountry: true, geoSubdivision: true, geoAsn: true });
    expect(geo.parse({})).toEqual({});
    const response = {
      geoCountry: { available: true, reason: null },
      geoSubdivision: { available: false, reason: "nodes" },
      geoAsn: { available: true, reason: null },
    };
    expect(geo.parse(response)).toEqual(response);
  });

  it("checks computed redirect targets and query parameters alongside the condition", () => {
    const rule = ruleInput.parse({
      name: "geo",
      phase: "redirect",
      expression: "ip.geoip.asnum eq 64512",
      action: {
        kind: "redirect",
        statusCode: 302,
        target: 'concat("/", ip.geoip.country)',
        setQuery: [{ name: "region", value: "", expression: "ip.geoip.subdivision" }],
      },
    });
    expect(geoRuleRequirements(rule)).toEqual([
      "geoip-asn-v1",
      "geoip-city-v1",
      "geoip-city-v1",
      "geoip-subdivision-v1",
    ]);
  });
});

describe("nodeSupportsFeature", () => {
  it("reads subdivisions from geoip-city-v1 only on nodes that predate geoip-country-v1", () => {
    const legacyCity = ["rules-v1", "geoip-city-v1"];
    const ipinfoOnly = ["rules-v1", "geoip-country-v1", "geoip-city-v1", "geoip-asn-v1"];
    const ipinfoAndCity = [...ipinfoOnly, "geoip-subdivision-v1"];
    expect(nodeSupportsFeature(legacyCity, "geoip-subdivision-v1")).toBe(true);
    expect(nodeSupportsFeature(ipinfoOnly, "geoip-subdivision-v1")).toBe(false);
    expect(nodeSupportsFeature(ipinfoAndCity, "geoip-subdivision-v1")).toBe(true);
    expect(nodeSupportsFeature(["rules-v1"], "geoip-subdivision-v1")).toBe(false);
    expect(nodeSupportsFeature(ipinfoOnly, "geoip-city-v1")).toBe(true);
    expect(nodeSupportsFeature(legacyCity, "geoip-asn-v1")).toBe(false);
  });
});
