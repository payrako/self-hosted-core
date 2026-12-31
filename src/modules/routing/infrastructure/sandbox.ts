import type { ConnectorRegistry } from "../../connectors/public-api";
import { Policy, StoredPolicy } from "../../../transport/v1/schemas";
import { fingerprint } from "../../../platform/crypto";
import { checkRule } from "../domain/decision";
import type { SnapshotFor } from "../application/rules";
export const initial = Policy.parse({
  schema: 1,
  strategy: "priority",
  order: ["atlas", "boreal"],
  fallback: true,
});
export const readStoredPolicy = (data: unknown) =>
  validatePolicy(data, StoredPolicy);
export function validatePolicy(
  data: unknown,
  schema: typeof Policy | typeof StoredPolicy = Policy,
) {
  const parsed = schema.parse(data);
  checkRule(parsed);
  return parsed;
}
// The legacy pair retains its exact v1 assignment, even for in-flight weighted policies.
export const snapshotFor =
  (catalog: ConnectorRegistry): SnapshotFor =>
  (rule, key, target) => {
    const bucket = parseInt(fingerprint(key).slice(0, 8), 16) % 100;
    const { atlasWeight = 50 } = rule;
    const { providers, metrics } = catalog;
    const legacy = rule.order.every((p) => p === "atlas" || p === "boreal");
    const preferred = legacy
      ? bucket < atlasWeight
        ? "atlas"
        : "boreal"
      : undefined;
    const unsupported = target
      ? providers.filter((p) => !catalog.supports(p, target))
      : [];
    return { bucket, providers, metrics, preferred, unsupported };
  };
