import { z } from "zod";
import { order, proof } from "./live";
const id = z.uuid(),
  version = z.int().nonnegative(),
  currency = z.enum(["EUR", "USD"]);
const provider = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/);
const policy = z.strictObject({
  enabled: z.boolean(),
  strategy: z.enum(["priority", "weighted", "adaptive"]),
  order: z.array(provider).max(16),
  overrides: z.array(z.strictObject({ currency, first: provider })).max(2),
  fallback: z.boolean(),
  weights: z.record(provider, z.int().min(1).max(100)).optional(),
});
const input = z.strictObject({
  orderId: order.orderId,
  currency,
  amount: z.int().min(50).max(10000000),
});
const observations = z.object({
  samples: z.int(),
  successes: z.int(),
  latencyMs: z.int().nullable(),
});
const decision = z.object({
  candidates: z.array(
    z.object({
      provider,
      version,
      storeId: z.string(),
      observations: observations.optional(),
    }),
  ),
  exclusions: z.array(
    z.object({
      provider,
      reason: z.enum(["disabled", "disconnected", "unsupported", "cooldown"]),
    }),
  ),
  reason: z.enum([
    "adaptive",
    "calibration",
    "weighted",
    "priority",
    "currency_override",
    "no_eligible_provider",
  ]),
  bucket: z.int(),
});
export const RoutingCommand = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("preview"), policy, order: input }),
  z.strictObject({ action: z.literal("publish"), version, policy, ...proof }),
  z.strictObject({ action: z.literal("prepare"), order: input, version }),
  z.strictObject({
    action: z.literal("confirm"),
    ticket: id,
    consent: z.literal(true),
    ...proof,
  }),
]);
export const RoutingReply = z.union([
  z.object({ ok: z.literal(true) }),
  z.object({ ticket: id, order: input, version, decision }),
  z.object({ decision }),
]);
const createdAt = z.string();
export const RoutingSnapshot = z.object({
  environment: z.literal("live"),
  paused: z.boolean(),
  version,
  policy,
  revisions: z.array(z.object({ version, policy, createdAt })),
  rails: z.array(
    z.object({
      provider,
      version,
      storeId: z.string().nullable(),
      currencies: z.array(currency),
      minAmount: z.int(),
      maxAmount: z.int(),
      ...observations.shape,
      cooldownUntil: z.string().nullable(),
    }),
  ),
  runs: z.array(
    z.object({
      id,
      version,
      order: input,
      decision,
      provider: provider.nullable(),
      createdAt,
      state: z.enum(["checking", "stopped", "unavailable", "dispatched"]),
      status: z
        .enum(["pending", "unknown", "confirmed", "declined", "rejected"])
        .nullable(),
      probes: z.array(
        z.object({
          provider,
          version,
          latencyMs: z.int(),
          code: z.enum([
            "ready",
            "unavailable",
            "throttled",
            "disabled",
            "credentials",
            "mismatch",
          ]),
        }),
      ),
    }),
  ),
});
