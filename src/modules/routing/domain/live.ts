import { assert } from "../../../shared-kernel/rules";
import type { Currency } from "../../../shared-kernel/money";
import { checkRule, decide } from "./decision";

export type LivePolicy = {
  enabled: boolean;
  strategy: "priority" | "weighted" | "adaptive";
  order: string[];
  overrides: { currency: Currency; first: string }[];
  fallback: boolean;
  weights?: Record<string, number>;
};
export type Health = {
  samples: number;
  successes: number;
  latencyMs: number | null;
  cooldownUntil: string | null;
};
export type Rail = Health & {
  provider: string;
  version: number;
  storeId: string | null;
  minAmount: number;
  maxAmount: number;
  currencies: readonly Currency[];
};
export type RouteOrder = {
  orderId: string;
  amount: number;
  currency: Currency;
};
export type Probe = {
  provider: string;
  version: number;
  code:
    | "ready"
    | "unavailable"
    | "throttled"
    | "disabled"
    | "credentials"
    | "mismatch";
  latencyMs: number;
};
export type Sample = {
  code: Probe["code"];
  latencyMs: number;
  at: Date;
  uncertain: boolean;
};

// Inputs are the latest 20 checks on this binding, newest first. A declined
// payment says nothing about availability. An ambiguous dispatch does.
export function health(samples: Sample[], now: Date): Health {
  const ready = (s: Sample) => s.code === "ready" && !s.uncertain;
  const successes = samples.filter(ready);
  const until =
    samples.length >= 2 &&
    !ready(samples[0]) &&
    !ready(samples[1]) &&
    samples[0].at.getTime() - samples[1].at.getTime() <= 60000
      ? samples[0].at.getTime() + 60000
      : 0;
  return {
    samples: samples.length,
    successes: successes.length,
    latencyMs: successes.length
      ? Math.round(
          successes.reduce((n, s) => n + s.latencyMs, 0) / successes.length,
        )
      : null,
    cooldownUntil: until > now.getTime() ? new Date(until).toISOString() : null,
  };
}

function common(policy: LivePolicy) {
  return {
    ...policy,
    strategy:
      policy.strategy === "adaptive" ? ("priority" as const) : policy.strategy,
  };
}
export function validateLivePolicy(policy: LivePolicy, providers: string[]) {
  assert(
    policy.order.length && policy.order.every((p) => providers.includes(p)),
    "unknown_connector",
  );
  assert(policy.strategy !== "weighted" || policy.weights, "invalid_weights");
  checkRule(common(policy));
}

export function route(
  policy: LivePolicy,
  rails: Rail[],
  order: RouteOrder,
  bucket: number,
) {
  const providers = rails.map((r) => r.provider);
  validateLivePolicy(policy, providers);
  const rail = (id: string) => rails.find((r) => r.provider === id)!;
  const exclusions = rails.flatMap((r) => {
    const reason = !policy.order.includes(r.provider)
      ? "disabled"
      : !r.storeId
        ? "disconnected"
        : !r.currencies.includes(order.currency) ||
            order.amount < r.minAmount ||
            order.amount > r.maxAmount
          ? "unsupported"
          : r.cooldownUntil
            ? "cooldown"
            : null;
    return reason ? [{ provider: r.provider, reason }] : [];
  });
  const available = (p: string) => !exclusions.some((e) => e.provider === p);
  // A policy without failover pins the intended first account, even during
  // cooldown. Never silently redistribute its traffic to another provider.
  const ranked = policy.order.filter((p) => !policy.fallback || available(p));
  const adaptive =
    policy.strategy === "adaptive" &&
    ranked.length > 1 &&
    ranked.every(available);
  // Give each eligible account a chance to acquire evidence. Otherwise a
  // healthy first account would prevent adaptive routing from ever learning.
  const calibrating = adaptive && ranked.some((p) => rail(p).samples < 3);
  if (calibrating) ranked.sort((a, b) => rail(a).samples - rail(b).samples);
  else if (adaptive)
    ranked.sort((a, b) => {
      const x = rail(a),
        y = rail(b);
      return (
        y.successes / y.samples - x.successes / x.samples ||
        (x.latencyMs ?? Infinity) - (y.latencyMs ?? Infinity)
      );
    });
  const plan = decide(
    { ...common(policy), order: ranked },
    { currency: order.currency, kind: "payment" },
    providers,
    { providers, metrics: {}, bucket },
  );
  const candidates = plan.order.filter(available).map((provider) => {
    const r = rail(provider);
    const { version, storeId, samples, successes, latencyMs } = r;
    return {
      provider,
      version,
      storeId: storeId!,
      observations: { samples, successes, latencyMs },
    };
  });
  const reason = !candidates.length
    ? "no_eligible_provider"
    : plan.reason === "currency_override"
      ? "currency_override"
      : calibrating
        ? "calibration"
        : adaptive
          ? "adaptive"
          : policy.strategy === "adaptive"
            ? "priority"
            : policy.strategy;
  return { candidates, exclusions, reason, bucket };
}
export type LiveDecision = ReturnType<typeof route>;
