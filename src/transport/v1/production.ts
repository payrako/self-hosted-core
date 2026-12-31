import { z } from "zod";

export const ProductionOverview = z.strictObject({
  environment: z.literal("production"),
  today: z.iso.date(),
  connected: z.array(z.string()),
  days: z.array(
    z.strictObject({
      date: z.iso.date(),
      provider: z.string(),
      currency: z.string(),
      confirmed: z.int().nonnegative(),
      pending: z.int().nonnegative(),
      unknown: z.int().nonnegative(),
      failed: z.int().nonnegative(),
      gross: z.string().regex(/^\d+$/),
    }),
  ),
});

const kind = z.enum(["payment", "recurring", "refund"]);
const state = z.enum([
  "succeeded",
  "declined",
  "rejected",
  "authorized",
  "pending",
  "unknown",
  "accepted",
  "failed",
  "reversed",
]);
const currency = z.enum(["XOF", "EUR", "USD"]);
export const OperationFilter = z.strictObject({
  limit: z.int().min(1).max(50),
  before: z.uuid().optional(),
  id: z.uuid().optional(),
  days: z.enum(["1", "7", "14", "30", "90"]).optional(),
  search: z
    .string()
    .regex(/^[a-z0-9._-]{1,64}$/i)
    .optional(),
  currency: currency.optional(),
  provider: z
    .string()
    .regex(/^[a-z0-9_-]{1,36}$/)
    .optional(),
  state: state.optional(),
  kind: kind.optional(),
});
export const ProductionOperations = z.strictObject({
  items: z.array(
    z.strictObject({
      id: z.uuid(),
      kind,
      state,
      currency,
      amount: z.int().positive(),
      orderId: z.string(),
      provider: z.string(),
      method: z.string(),
      parent: z.uuid().nullable(),
      createdAt: z.iso.datetime(),
      updatedAt: z.iso.datetime(),
    }),
  ),
  next: z.uuid().nullable(),
});
