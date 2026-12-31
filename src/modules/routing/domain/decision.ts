import type { OperationKind } from "../../../shared-kernel/operations";
import { assert } from "../../../shared-kernel/rules";
import type { Currency } from "../../../shared-kernel/money";
export type Strategy = "priority" | "cost" | "latency" | "success" | "weighted";
export type Rule = {
  strategy: Strategy;
  order: readonly string[];
  overrides: readonly { currency: Currency; first: string }[];
  fallback: boolean;
  atlasWeight?: number;
  weights?: Readonly<Record<string, number>>;
};
export type Snapshot = {
  providers: readonly string[];
  metrics: Readonly<
    Record<string, { cost: number; latency: number; success: number }>
  >;
  bucket: number;
  preferred?: string;
  unsupported?: readonly string[];
};
export type Target = {
  currency: Currency;
  boundTo?: string;
  kind: OperationKind;
  capture?: string;
};
export function checkRule(rule: Rule) {
  if (rule.weights) {
    const weights = rule.weights;
    assert(
      rule.strategy === "weighted" &&
        Object.keys(weights).length === rule.order.length &&
        rule.order.every(
          (id) =>
            Object.hasOwn(weights, id) &&
            Number.isInteger(weights[id]) &&
            weights[id] > 0,
        ) &&
        Object.values(weights).reduce((a, b) => a + b, 0) === 100,
      "invalid_weights",
    );
  }
  assert(new Set(rule.order).size === rule.order.length, "duplicate_provider");
  assert(
    new Set(rule.overrides.map((o) => o.currency)).size ===
      rule.overrides.length,
    "conflicting_overrides",
  );
  assert(
    rule.overrides.every((o) => rule.order.includes(o.first)),
    "unreachable_override",
  );
}
export function decide(
  rule: Rule,
  request: Target,
  enabled: readonly string[],
  snapshot: Snapshot,
) {
  const { providers, metrics, bucket, preferred } = snapshot;
  const eligible = rule.order.filter(
    (p) =>
      providers.includes(p) &&
      !snapshot.unsupported?.includes(p) &&
      enabled.includes(p) &&
      (!request.boundTo || p === request.boundTo),
  );
  const excluded = providers
    .filter((p) => !eligible.includes(p))
    .map((provider) => ({
      provider,
      reason: !enabled.includes(provider)
        ? "disconnected"
        : snapshot.unsupported?.includes(provider)
          ? "unsupported"
          : rule.order.includes(provider)
            ? "token_binding"
            : "disabled",
    }));
  const override = rule.overrides.find((o) => o.currency === request.currency);
  const strategy = rule.strategy;
  let weighted: string | undefined =
    preferred ?? eligible[Math.floor((bucket * eligible.length) / 100)];
  if (strategy === "weighted" && rule.weights && eligible.length) {
    const weights = rule.weights;
    const total = eligible.reduce((sum, p) => sum + weights[p], 0);
    let threshold = bucket * total;
    weighted = eligible.find((id) => (threshold -= 100 * weights[id]) < 0);
  }
  const first =
    override?.first ?? (strategy === "weighted" ? weighted : undefined);
  if (first && eligible.includes(first))
    eligible.sort((a, b) => Number(b === first) - Number(a === first));
  else if (
    strategy === "cost" ||
    strategy === "latency" ||
    strategy === "success"
  ) {
    eligible.sort(
      (a, b) =>
        (metrics[a][strategy] - metrics[b][strategy]) *
        (strategy === "success" ? -1 : 1),
    );
  }
  return {
    strategy,
    excluded,
    metrics,
    bucket,
    reason: !eligible.length
      ? "no_eligible_provider"
      : override && eligible[0] === override.first
        ? "currency_override"
        : strategy,
    order: rule.fallback ? eligible : eligible.slice(0, 1),
  };
}
export type Decision = ReturnType<typeof decide>;
export function pinOriginal(
  decision: Decision,
  provider: string,
  enabled: readonly string[],
): Decision {
  assert(enabled.includes(provider), "parent_provider_disabled");
  assert(
    Object.hasOwn(decision.metrics, provider) &&
      !decision.excluded.some(
        (item) => item.provider === provider && item.reason === "unsupported",
      ),
    "unsupported_parent_operation",
  );
  return {
    ...decision,
    order: [provider],
    excluded: decision.excluded.filter((row) => row.provider !== provider),
    reason: "original_provider",
  };
}
