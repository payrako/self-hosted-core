import { z } from "zod";
import { order, proof } from "./live";
const id = z.uuid(),
  reference = order.orderId,
  amount = z.int().positive().max(10000000);
const currency = z.enum(["XOF", "EUR", "USD"]);
const reason = z.enum(["requested_by_customer", "duplicate"]);
export const RefundStatus = z.enum([
  "unknown",
  "pending",
  "accepted",
  "succeeded",
  "failed",
  "reversed",
]);
export const RefundInput = z.strictObject({
  paymentId: id,
  reference,
  currency,
  reason,
  amount: amount.optional(),
});
export const RefundView = RefundInput.extend({
  id,
  amount,
  environment: z.literal("live"),
  provider: z.string(),
  status: RefundStatus,
  creditNoteId: id.optional(),
  revision: z.int().positive(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export const RefundBalance = z.strictObject({
  paymentId: id,
  orderId: reference,
  provider: z.string(),
  currency,
  amount,
  refunded: z.int().nonnegative(),
  reserved: z.int().nonnegative(),
  remaining: z.int().nonnegative(),
  otherFlow: z.literal(true).optional(),
  blocked: z
    .enum([
      "unsupported",
      "unconfirmed",
      "review",
      "pending",
      "complete",
      "disconnected",
      "capture_required",
      "disabled",
    ])
    .nullable(),
});
export const RefundQuery = z.strictObject({
  paymentId: id.optional(),
  reference: reference.optional(),
  after: id.optional(),
  limit: z
    .string()
    .regex(/^(?:[1-9]|[1-4][0-9]|50)$/)
    .optional(),
});
export const RefundPage = z.strictObject({
  data: z.array(RefundView),
  nextCursor: id.nullable(),
});
export const RefundAdmin = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("settings"),
    version: z.int().nonnegative(),
    enabled: z.boolean(),
    destinationVersion: z.int().positive().nullable(),
    subscribe: z.boolean(),
    consent: z.literal(true),
    ...proof,
  }),
  z.strictObject({
    action: z.literal("search"),
    query: z.string().trim().max(64),
    after: id.optional(),
  }),
  z.strictObject({
    action: z.literal("history"),
    paymentId: id.optional(),
    after: id.optional(),
  }),
  z.strictObject({
    action: z.literal("submit"),
    input: RefundInput.required(),
    key: id,
    expected: amount,
    consent: z.literal(true),
    ...proof,
  }),
  z.strictObject({ action: z.literal("refresh"), id }),
]);
export const RefundPanel = z.strictObject({
  environment: z.literal("live"),
  available: z.boolean(),
  paused: z.boolean(),
  mfa: z.boolean(),
  version: z.int().nonnegative(),
  enabled: z.boolean(),
  destinationVersion: z.int().nullable(),
  subscribed: z.boolean(),
  payments: z.array(RefundBalance),
  nextCursor: id.nullable(),
  history: RefundPage,
});
export const RefundReply = z.union([
  RefundPanel,
  RefundPage,
  RefundView,
  z.strictObject({ ok: z.literal(true) }),
]);
