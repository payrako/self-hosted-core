import { z } from "zod";
import { currencies, maxAmount } from "../../shared-kernel/money";
import { statuses } from "../../modules/payments/public-api";
export { statuses };
import { isConnectorId } from "../../modules/connectors/public-api";
import { catalog, extended, hasDirect } from "../../psp";
export const providers = catalog.providers;
export const Provider = z.enum(providers);
export type Provider = z.infer<typeof Provider>;
export const Currency = z.enum(currencies);
const Money = {
  amount: z.number().int().positive().max(maxAmount),
  currency: Currency,
};
const Identifier = z.string().regex(/^sim_[a-zA-Z0-9_-]{1,48}$/);
const Action = { parent: z.uuid() };
const Common = {
  ...Money,
  scenario: z
    .enum(["normal", "unavailable", "decline", "timeout", "action"])
    .default("normal"),
  boundTo: Provider.optional(),
};
const payment = z.strictObject({
  ...Common,
  kind: z.literal("payment"),
  capture: z.enum(["auto", "manual"]).default("auto"),
});
// Model direct rails as distinct commands so the generated OpenAPI can express
// the same required fields, operator names and currencies as the runtime parser.
const standard = z.discriminatedUnion("kind", [
  hasDirect
    ? payment.extend({
        boundTo: z
          .enum(providers.filter((id) => !Object.hasOwn(catalog.direct, id)))
          .optional(),
      })
    : payment,
  z.strictObject({
    ...Common,
    kind: z.literal("split"),
    beneficiaries: z.array(Identifier).min(2).max(20),
  }),
  z.strictObject({
    ...Common,
    kind: z.literal("transfer"),
    from: Identifier,
    to: Identifier,
  }),
  z.strictObject({ ...Common, kind: z.literal("payout"), to: Identifier }),
  z.strictObject({
    ...Common,
    kind: z.literal("recurring"),
    mandate: Identifier,
  }),
  ...(["capture", "refund", "cancel"] as const).map((kind) =>
    z.strictObject({ ...Common, ...Action, kind: z.literal(kind) }),
  ),
]);
const directPayments = Object.entries(catalog.direct).map(([provider, spec]) =>
  payment.extend({
    boundTo: z.literal(provider),
    currency: z.enum(spec.currencies),
    scenario: z.literal("normal").default("normal"),
    capture: z.literal("auto").default("auto"),
    direct: z.strictObject({
      paymentMethod: z.enum(spec.methods),
      payerPhone: z
        .string()
        .min(6)
        .max(18)
        .regex(new RegExp(spec.phonePattern)),
    }),
  }),
);
export const Command = hasDirect
  ? z.union([standard, ...directPayments])
  : standard;
export const Schedule = z.strictObject({
  ...Money,
  mandate: Identifier,
  first: z.iso.datetime({ offset: true }),
  timezone: z.string().min(1).max(64),
  periodDays: z.number().int().min(1).max(365),
});
const policyFields = (provider: z.ZodString | typeof Provider, max: number) =>
  z.strictObject({
    schema: z.literal(1),
    strategy: z.enum(["priority", "weighted", "cost", "success", "latency"]),
    order: z.array(provider).min(1).max(max),
    atlasWeight: z.number().int().min(0).max(100).default(50),
    fallback: z.boolean(),
    overrides: z
      .array(z.strictObject({ currency: Currency, first: provider }))
      .max(7)
      .default([]),
  });
const BasePolicy = policyFields(Provider, providers.length);
const allocation = {
  weights: z.record(z.string(), z.int().min(1).max(100)).optional(),
};
export const Policy = extended ? BasePolicy.extend(allocation) : BasePolicy;
// A retired provider must not prevent merchants from reading or replacing their policy.
export const StoredPolicy = policyFields(
  z.string().refine(isConnectorId),
  Number.MAX_SAFE_INTEGER,
).extend(allocation);
export type Policy = z.infer<typeof Policy>;
export const Outcome = z.strictObject({
  eventId: z.uuid(),
  attempt: z.uuid(),
  provider: Provider,
  outcome: z.enum(["succeeded", "failed"]),
});
export const Event = z.strictObject({
  id: z.uuid(),
  type: z.string(),
  operation: z.uuid(),
  state: z.string(),
  revision: z.int(),
  environment: z.literal("sandbox"),
});
export const CaseAction = z.strictObject({
  action: z.enum(["return", "open", "won", "lost"]),
});
export const Delivery = z.enum(["queued", "delivered", "dead"]);
export const Activity = z.object({
  deliveries: z.array(
    z.object({
      id: z.uuid(),
      operation: z.uuid(),
      type: z.string(),
      status: Delivery,
      tries: z.int(),
      created: z.string(),
    }),
  ),
  reviews: z.array(
    z.object({ operation: z.uuid(), reason: z.string(), created: z.string() }),
  ),
});
const Daily = z.object({
  date: z.string(),
  count: z.int(),
  success: z.int(),
  volume: z.string(),
  atlas: z.int(),
  boreal: z.int(),
});
export const Analytics = z.object({
  days: z.number(),
  currency: Currency,
  series: z.array(
    extended
      ? Daily.extend({ byProvider: z.record(z.string(), z.int()) })
      : Daily,
  ),
});
