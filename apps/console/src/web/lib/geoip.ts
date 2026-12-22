import {
  GEO_ASN,
  GEO_COUNTRY,
  GEO_SUBDIVISION,
  geoFieldRequirements,
  geoRuleRequirements,
  type Node,
  nodeSupportsFeature,
  type RuleInput,
  type RuleVersion,
  ruleInput,
  type SiteFeatures,
} from "@edgeweir/contract";
import { ExpressionError } from "@edgeweir/rule-engine";
import { m } from "../paraglide/messages.js";
import { getLocale } from "../paraglide/runtime.js";

export function siteGeoLocks(
  features?: Pick<SiteFeatures, "geoCountry" | "geoSubdivision" | "geoAsn">,
) {
  const missing = new Set<string>();
  if (features?.geoCountry?.available === false) missing.add(GEO_COUNTRY);
  if (missing.has(GEO_COUNTRY) || features?.geoSubdivision?.available === false)
    missing.add(GEO_SUBDIVISION);
  if (features?.geoAsn?.available === false) missing.add(GEO_ASN);
  return missing;
}

export function platformGeoLocks(nodes: Pick<Node, "status" | "supportedFeatures">[]) {
  const active = nodes.filter((n) => n.status === "active");
  return new Set<string>(
    [GEO_COUNTRY, GEO_SUBDIVISION, GEO_ASN].filter((feature) =>
      active.some((n) => !nodeSupportsFeature(n.supportedFeatures, feature)),
    ),
  );
}

export function geoNotice(missing: ReadonlySet<string>) {
  const fields = [
    missing.has(GEO_COUNTRY) && m.geo_country(),
    missing.has(GEO_SUBDIVISION) && m.access_geo_subdivisions(),
    missing.has(GEO_ASN) && m.geo_asn(),
  ];
  return m.geo_nodes_missing({
    fields: fields.filter(Boolean).join(getLocale() === "zh-CN" ? "、" : ", "),
  });
}

export function geoFieldLocked(missing: ReadonlySet<string>, field: string) {
  return geoFieldRequirements(field).some((feature) => missing.has(feature));
}

export function geoRuleLocked(missing: ReadonlySet<string>, rule: RuleInput) {
  if (!missing.size) return false;
  try {
    return geoRuleRequirements(rule).some((feature) => missing.has(feature));
  } catch (error) {
    if (error instanceof ExpressionError) return false; // Still being typed.
    throw error;
  }
}

export function geoRestoreLocked(missing: ReadonlySet<string>, rule: RuleVersion["rule"]) {
  if (!missing.size || !rule.enabled) return false;
  const parsed = ruleInput.safeParse(rule);
  return parsed.success && geoRuleLocked(missing, parsed.data);
}

export function geoControls(
  missing: ReadonlySet<string>,
  draft: { enabled: boolean; countries: string[]; subdivisions: string[]; asns: string[] },
) {
  const countries = missing.has(GEO_COUNTRY);
  const subdivisions = missing.has(GEO_SUBDIVISION);
  const asns = missing.has(GEO_ASN);
  const clear = {
    ...(countries && draft.countries.length ? { countries: [] } : {}),
    ...(subdivisions && draft.subdivisions.length ? { subdivisions: [] } : {}),
    ...(asns && draft.asns.length ? { asns: [] } : {}),
  };
  const needsClear = Object.keys(clear).length > 0;
  return {
    countries,
    subdivisions,
    asns,
    clear: needsClear ? clear : null,
    disabled: !draft.enabled && (needsClear || (countries && subdivisions && asns)),
  };
}
