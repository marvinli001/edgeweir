import { GEO_ASN, GEO_COUNTRY, GEO_SUBDIVISION, ruleInput } from "@edgeweir/contract";
import { describe, expect, it } from "vitest";
import {
  geoControls,
  geoFieldLocked,
  geoNotice,
  geoRestoreLocked,
  geoRuleLocked,
  platformGeoLocks,
  siteGeoLocks,
} from "../../src/web/lib/geoip";
import { overwriteGetLocale } from "../../src/web/paraglide/runtime.js";

const lite = ["geoip-country-v1", GEO_COUNTRY, GEO_ASN];
const draft = { enabled: false, countries: ["NZ"], subdivisions: [], asns: [] };

describe("GeoIP controls", () => {
  it("locks new geo access without locking the switch of an enabled site", () => {
    const missing = platformGeoLocks([{ status: "active", supportedFeatures: [] }]);
    expect(geoControls(missing, draft)).toMatchObject({
      countries: true,
      subdivisions: true,
      asns: true,
      disabled: true,
    });
    expect(geoControls(missing, { ...draft, countries: [] }).disabled).toBe(true);
    expect(geoControls(missing, { ...draft, enabled: true }).disabled).toBe(false);
    expect(siteGeoLocks()).toEqual(new Set());
    expect(siteGeoLocks({ geoCountry: { available: false, reason: "nodes" } })).toEqual(
      new Set([GEO_COUNTRY, GEO_SUBDIVISION]),
    );
  });

  it("allows country and ASN with Lite, and clears only a stored unsupported subdivision", () => {
    const missing = platformGeoLocks([
      { status: "active", supportedFeatures: lite },
      { status: "disabled", supportedFeatures: [] },
    ]);
    expect(geoControls(missing, draft)).toEqual({
      countries: false,
      subdivisions: true,
      asns: false,
      disabled: false,
      clear: null,
    });
    expect(geoControls(missing, { ...draft, subdivisions: ["NZ-AUK"] })).toMatchObject({
      disabled: true,
      clear: { subdivisions: [] },
    });
    overwriteGetLocale(() => "zh-CN");
    expect(geoNotice(missing)).toContain("一级行政区");
    expect(platformGeoLocks([{ status: "active", supportedFeatures: [GEO_COUNTRY] }])).toEqual(
      new Set([GEO_ASN]),
    );
  });

  it("locks fields and typed rules in both scopes without matching string literals", () => {
    const missing = new Set([GEO_ASN, GEO_SUBDIVISION]);
    for (const field of ["ip.geoip.asnum", "ip.geoip.as_name", "ip.geoip.subdivision"])
      expect(geoFieldLocked(missing, field)).toBe(true);
    expect(geoFieldLocked(missing, "ip.geoip.country")).toBe(false);
    const rule = ruleInput.parse({
      name: "draft",
      phase: "waf-custom",
      enabled: false,
      expression: 'lower(ip.geoip.as_name) eq "test"',
      action: { kind: "block" },
    });
    expect(geoRuleLocked(missing, rule)).toBe(true);
    expect(geoRestoreLocked(missing, rule)).toBe(false);
    expect(geoRestoreLocked(missing, { ...rule, enabled: true })).toBe(true);
    expect(geoRuleLocked(missing, { ...rule, expression: 'http.host eq "ip.geoip.as_name"' })).toBe(
      false,
    );
    expect(geoRuleLocked(missing, { ...rule, expression: "ip.geoip." })).toBe(false);
  });
});
