import { parse as yaml } from "yaml";
import { Problem, assert, isRequestKey } from "../../shared-kernel/rules";
import { checkRule } from "../../modules/routing/public-api";
import type { Submission } from "../../modules/payments/public-api";
import { Command, Policy } from "./schemas";

// Keep normalized v1 fields in their original schema order, including defaults.
export function submission(raw: unknown, key?: string): Submission {
  if (key !== undefined) assert(isRequestKey(key), "invalid_idempotency_key");
  const request = Command.parse(raw);
  return {
    request,
    needsAction: request.scenario === "action",
  };
}
export function readRule(input: unknown) {
  if (typeof input !== "string") return Policy.parse(input);
  try {
    const result = Policy.parse(
      yaml(input, { maxAliasCount: 0, uniqueKeys: true }),
    );
    checkRule(result);
    return result;
  } catch {
    throw new Problem("invalid_rule");
  }
}
