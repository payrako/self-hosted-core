import { z } from "zod";
import { scopes } from "../../modules/credentials/public-api";
import { order, proof } from "./live";
import { credentialName, CredentialSnapshot } from "./credentials";

const id = z.uuid(),
  days = z.int().min(1).max(365),
  version = z.int().positive();
const grant = {
  name: credentialName,
  scopes: z
    .array(
      z.enum([
        "read",
        "payments",
        "refunds",
        "disputes",
        "subscriptions",
        "billing",
        "fiscal",
        "reconciliation",
      ]),
    )
    .min(1)
    .max(8),
  consent: z.literal(true),
};
const ceilings = {
  dailyLimit: z.int().positive(),
  directMax: z.int().positive(),
  hostedMax: z.int().min(50),
};
const limits = {
  version: z.int().nonnegative(),
  accepting: z.boolean(),
  ...ceilings,
};
export const LiveKeyCommand = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("limits"),
    ...limits,
    consent: z.literal(true),
    ...proof,
  }),
  z.strictObject({ action: z.literal("issue"), ...grant, days, ...proof }),
  z.strictObject({
    action: z.literal("edit"),
    id,
    version,
    ...grant,
    ...proof,
  }),
  z.strictObject({
    action: z.literal("rotate"),
    id,
    version,
    days,
    overlap: z.union([z.literal(0), z.literal(15)]),
    consent: z.literal(true),
    ...proof,
  }),
  z.strictObject({ action: z.literal("revoke"), id, version, ...proof }),
]);
export const LiveKeyReply = z.union([
  z.strictObject({ id, secret: z.string() }),
  z.strictObject({ ok: z.literal(true) }),
]);
export const LiveKeySnapshot = CredentialSnapshot.pick({
  keys: true,
  events: true,
  paused: true,
}).extend({
  environment: z.literal("live"),
  enabled: z.boolean(),
  mfa: z.boolean(),
  refundsAvailable: z.boolean().optional(),
  keys: z.array(
    CredentialSnapshot.shape.keys.element.extend({
      scopes: z
        .array(z.enum([...scopes, "billing", "fiscal", "reconciliation"]))
        .min(1)
        .max(scopes.length),
    }),
  ),
  billingAvailable: z.boolean().optional(),
  subscriptionsAvailable: z.boolean().optional(),
  disputesAvailable: z.boolean().optional(),
  ...limits,
  ceilings: z.strictObject(ceilings),
  usedToday: z.int(),

  requestsPerMinute: z.int(),
});

export const MerchantPaymentInput = z.union([
  z.strictObject({
    reference: order.orderId,
    amount: z.int().min(1).max(10000000),
    currency: z.literal("XOF"),
    paymentMethod: z.enum(["wave", "orange", "djamo", "mtn", "moov"]),
    customer: z.strictObject({ phone: order.phone }),
  }),
  z.strictObject({
    reference: order.orderId,
    amount: z.int().min(50).max(10000000),
    currency: z.enum(["EUR", "USD"]),
    paymentMethod: z.literal("hosted"),
  }),
]);
export const MerchantList = z.strictObject({
  reference: order.orderId.optional(),
  after: id.optional(),
  limit: z
    .string()
    .regex(/^(?:[1-9]|[1-4][0-9]|50)$/)
    .optional(),
});
export const MerchantPayment = z.strictObject({
  id,
  reference: z.string(),
  environment: z.literal("live"),
  provider: z.string().nullable(),
  amount: z.int(),
  currency: z.enum(["XOF", "EUR", "USD"]),
  paymentMethod: z.string(),
  status: z.enum([
    "checking",
    "unavailable",
    "pending",
    "authorized",
    "confirmed",
    "declined",
    "rejected",
    "unknown",
  ]),
  createdAt: z.string(),
  nextAction: z
    .union([
      z.strictObject({ type: z.literal("ussd"), paymentMethod: z.string() }),
      z.strictObject({
        type: z.literal("redirect"),
        paymentMethod: z.string(),
        url: z.url({ protocol: /^https$/ }),
      }),
    ])
    .optional(),
});
export const MerchantPage = z.strictObject({
  data: z.array(MerchantPayment),
  nextCursor: id.nullable(),
});
