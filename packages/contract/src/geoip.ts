import { type Expression, parseExpression, parseValueExpression } from "@edgeweir/rule-engine";
import type { GeoSettings } from "./access-control";
import type { RuleInput } from "./rules";

export const GEO_COUNTRY = "geoip-city-v1";
export const GEO_SUBDIVISION = "geoip-subdivision-v1";
export const GEO_ASN = "geoip-asn-v1";

export function geoAccessRequirements(geo: GeoSettings): string[] {
  if (!geo.enabled) return [];
  return [
    ...(geo.countries.length || geo.subdivisions.length ? [GEO_COUNTRY] : []),
    ...(geo.subdivisions.length ? [GEO_SUBDIVISION] : []),
    ...(geo.asns.length ? [GEO_ASN] : []),
  ];
}

export function geoFieldRequirements(field: string): string[] {
  switch (field) {
    case "ip.geoip.country":
      return [GEO_COUNTRY];
    case "ip.geoip.subdivision":
      return [GEO_COUNTRY, GEO_SUBDIVISION];
    case "ip.geoip.asnum":
    case "ip.geoip.as_name":
      return [GEO_ASN];
    default:
      return [];
  }
}

export function geoExpressionRequirements(expression: Expression): string[] {
  return [
    ...(expression.op === "call" ? [] : geoFieldRequirements(expression.field)),
    ...expression.children.flatMap(geoExpressionRequirements),
  ];
}

export function ruleValueSources(action: RuleInput["action"]): string[] {
  if (action.kind === "redirect" || action.kind === "rewrite")
    return [action.target, ...action.setQuery.map((param) => param.expression)];
  if (action.kind === "request_header" || action.kind === "response_header")
    return [action.expression];
  return [];
}

/** Conditions and computed action values, including nested calls. */
export function geoRuleRequirements(
  rule: Pick<RuleInput, "phase" | "expression" | "action">,
  condition = parseExpression(rule.expression, rule.phase),
): string[] {
  return [
    ...geoExpressionRequirements(condition),
    ...ruleValueSources(rule.action)
      .filter(Boolean)
      .flatMap((source) => geoExpressionRequirements(parseValueExpression(source, rule.phase))),
  ];
}
