import { queryArgValue } from "./bytes.ts";
import { evaluate } from "./evaluate.ts";
import { ARG_FIELD } from "./fields.ts";
import { type Expression, ExpressionError } from "./model.ts";

export type Truth = boolean | "unknown";
export type Unavailable = "missing" | "disabled" | "masked" | "truncated";
export interface ReplaySample {
  values: Record<string, string | boolean | number>;
  unavailable: Record<string, Unavailable>;
}
export type Evidence = Record<string, Unavailable | "empty" | "present">;

const raw = "http.request.body.raw";
const query = "http.request.uri.query";

// Only hand complete leaves to the two-valued evaluator. Body functions have
// implicit inputs that are not children of the expression.
export function inputs(e: Expression, sample: ReplaySample, evidence: Evidence) {
  let values = sample.values;
  let complete = true;
  function read(key: string) {
    const value = values[key];
    const reason =
      sample.unavailable[key] ??
      (key.startsWith("http.request.headers.") && value === undefined
        ? sample.unavailable["http.request.headers"]
        : undefined);
    if (reason || value === undefined) {
      evidence[key] = reason ?? "missing";
      complete = false;
    } else evidence[key] = value === "" ? "empty" : "present";
  }
  function visit(node: Expression) {
    const key = node.field;
    if (key === "form_value" || key === "json_value" || key === "http.request.body.filenames") {
      read(raw);
      read("http.request.headers.content-type");
    } else if (key.startsWith(`${ARG_FIELD}.`)) {
      read(query);
      const text = values[query];
      if (typeof text === "string" && !sample.unavailable[query]) {
        if (values === sample.values) values = { ...sample.values };
        values[key] = queryArgValue(text, key.slice(ARG_FIELD.length + 1));
        read(key);
      }
    } else if (key && node.op !== "call" && node.op !== "const") read(key);
    for (const child of node.children) visit(child);
  }
  visit(e);
  return complete ? values : undefined;
}

export function evaluateTriState(
  expression: Expression,
  sample: ReplaySample,
  lists: Record<string, string[]> = {},
  evidence: Evidence = {},
): Truth {
  const { op, children } = expression;
  if (op === "and" || op === "or") {
    const decisive = op === "or";
    let unknown = false;
    for (const child of children) {
      const result = evaluateTriState(child, sample, lists, evidence);
      if (result === decisive) return decisive;
      if (result === "unknown") unknown = true;
    }
    return unknown ? "unknown" : !decisive;
  }
  if (op === "not") {
    const result = evaluateTriState(children[0] as Expression, sample, lists, evidence);
    return result === "unknown" ? result : !result;
  }
  if (op === "in_list" && !Object.hasOwn(lists, expression.value)) {
    evidence["ip.list"] = "missing";
    return "unknown";
  }
  const values = inputs(expression, sample, evidence);
  if (!values) return "unknown";
  try {
    return evaluate(expression, values, lists);
  } catch (error) {
    if (error instanceof ExpressionError) return "unknown";
    throw error;
  }
}
