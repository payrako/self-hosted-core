import { BillingPayer } from "./billing";
import { z } from "zod";
import { proof, order } from "./live";
const id = z.uuid(),
  date = z.iso.datetime(),
  revision = z.int().positive(),
  cadence = z.enum(["week", "month", "year"]);
const status = z.enum([
  "pending",
  "active",
  "due",
  "processing",
  "paused",
  "past_due",
  "review",
  "cancelled",
  "completed",
  "expired",
]);
const shared = {
  reference: order.orderId,
  cadence,
  cycles: z.int().min(2).max(600).optional(),
};
const wallet = z.enum(["orange", "wave", "moov", "mtn", "djamo"]);
const provider = z.enum(["stripe", "adyen", "jeko"]);
export const SubscriptionInput = z.union([
  z.strictObject({
    ...shared,
    provider: z.enum(["stripe", "adyen"]),
    method: z.literal("hosted"),
    currency: z.enum(["EUR", "USD"]),
    amount: z.int().min(50).max(10000000),
  }),
  z.strictObject({
    ...shared,
    provider: z.literal("jeko"),
    method: wallet,
    currency: z.literal("XOF"),
    amount: z.int().min(1).max(10000000),
  }),
]);
export const SubscriptionChange = z.strictObject({
  action: z.enum(["pause", "resume", "cancel"]),
  revision,
  consent: z.literal(true),
});
export const SubscriptionView = z.strictObject({
  ...shared,
  id,
  environment: z.literal("live"),
  provider,
  method: z.union([wallet, z.literal("hosted")]),
  currency: z.enum(["EUR", "USD", "XOF"]),
  amount: z.int().positive(),
  cycles: z.int().positive().nullable(),
  automatic: z.boolean(),
  revision,
  status,
  paid: z.int().nonnegative(),
  reason: z.string().nullable(),
  createdAt: date,
  updatedAt: date,
  expiresAt: date,
  anchor: date.nullable(),
  nextDue: date.nullable(),
  paymentId: id.nullable(),
});
export const SubscriptionLink = SubscriptionView.extend({
  url: z.url().nullable(),
});
export const SubscriptionDetail = SubscriptionView.extend({
  payments: z.array(
    z.strictObject({
      id,
      dueAt: date,
      approvedAt: date.nullable(),
      kind: z.enum(["approval", "renewal", "enrollment"]),
      status: z.enum([
        "pending",
        "unknown",
        "declined",
        "rejected",
        "confirmed",
      ]),
    }),
  ),
  history: z.array(
    z.strictObject({ revision, source: z.string(), status, at: date }),
  ),
});
const search = {
  status: status.optional(),
  after: id.optional(),
  reference: order.orderId.optional(),
};
export const SubscriptionQuery = z.strictObject({
  ...search,
  limit: z
    .string()
    .regex(/^(?:[1-9]|[1-4][0-9]|50)$/)
    .optional(),
});
export const SubscriptionPage = z.strictObject({
  data: z.array(SubscriptionView),
  nextCursor: id.nullable(),
});
const settings = {
  version: z.int().nonnegative(),
  enabled: z.boolean(),
  destinationVersion: z.int().positive().nullable(),
};
export const SubscriptionPanel = SubscriptionPage.extend({
  ...settings,
  subscribed: z.boolean(),
  providers: z.array(provider),
  mfa: z.boolean(),
  available: z.boolean(),
  paused: z.boolean(),
  hostedMax: z.int().positive(),
  directMax: z.int().positive(),
});
export const SubscriptionAdmin = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("search"), ...search }),
  z.strictObject({ action: z.literal("detail"), id }),
  z.strictObject({
    action: z.literal("settings"),
    ...settings,
    subscribe: z.boolean(),
    consent: z.literal(true),
    ...proof,
  }),
  z.strictObject({
    action: z.literal("create"),
    key: id,
    input: SubscriptionInput,
    consent: z.literal(true),
    ...proof,
  }),
  z.strictObject({
    action: z.literal("change"),
    key: id,
    id,
    input: SubscriptionChange,
    ...proof,
  }),
  z.strictObject({ action: z.literal("link"), id, ...proof }),
]);
export const SubscriptionReply = z.union([
  SubscriptionPanel,
  SubscriptionDetail,
  SubscriptionLink,
  z.strictObject({ ok: z.literal(true) }),
]);
export const SubscriptionPayer = SubscriptionView.extend({
  merchant: z.string(),
  billing: BillingPayer.optional(),
  termsVersion: z.literal(1),
  canPay: z.boolean(),
  nextAction: z
    .union([
      z.strictObject({
        type: z.literal("redirect"),
        paymentMethod: z.string(),
        url: z.url({ protocol: /^https$/ }),
      }),
      z.strictObject({ type: z.literal("ussd"), paymentMethod: z.string() }),
    ])
    .nullable(),
});
export const SubscriptionConsent = z.strictObject({
  action: z.enum(["approve", "cancel", "trial", "accept_price", "unsubscribe"]),
  proposalId: id.optional(),
  consent: z.literal(true),
  revision,
  termsVersion: z.literal(1),
  phone: order.phone.optional(),
});
