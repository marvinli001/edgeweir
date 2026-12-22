import { cacheRuleExpression, geoExpressionRequirements } from "@edgeweir/contract";
import {
  type Expression,
  listReferences,
  parseExpression,
  type StructuredCacheCondition,
  structuredCacheCondition,
} from "@edgeweir/rule-engine";
import type { Executor } from "../services/revisions";
import { fail } from "./errors";
import { assertGeoFeatures } from "./node-features";

/**
 * Longest stored cache rule condition. Input expressions are at most 16384
 * characters, but the builder's expression of long structured lists (and so
 * the migrated rules) can be longer; they stay valid.
 */
const STORED_CACHE_EXPRESSION_MAX = 131_072;

/** Parses a stored (or contract-validated) cache rule condition; throws ExpressionError. */
export function parseCacheCondition(source: string): Expression {
  return parseExpression(source, "cache", { maxLength: STORED_CACHE_EXPRESSION_MAX });
}

/** The condition of a stored cache rule row (rows from before G5 have only the lists). */
export function storedCacheExpression(row: {
  expression: string;
  pathPrefixes: string[];
  paths: string[];
  extensions: string[];
}): string {
  return cacheRuleExpression(row);
}

/** The builder's form of a condition when it has one, else null (also for invalid ones). */
export function structuredForm(source: string): StructuredCacheCondition | null {
  try {
    return structuredCacheCondition(parseCacheCondition(source));
  } catch {
    return null;
  }
}

/** Validate conditions before storing them and resolve their list references. */
export async function checkCacheConditions(tx: Executor, clusterId: string, sources: string[]) {
  const expressions = sources.map((source) => {
    try {
      return parseCacheCondition(source);
    } catch (error) {
      return fail("RULE_INVALID", `invalid cache rule condition: ${(error as Error).message}`);
    }
  });
  await assertGeoFeatures(tx, [clusterId], expressions.flatMap(geoExpressionRequirements));
  return expressions.map(listReferences);
}
