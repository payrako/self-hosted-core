import { z } from "zod";
import { Currency, Provider, statuses, Delivery } from "./schemas";
export const HistoryQuery = z.strictObject({
  before: z.uuid().optional(),
  days: z.enum(["1", "7", "30", "90"]).optional(),
  kind: z
    .enum([
      "refund",
      "payment",
      "transfer",
      "recurring",
      "split",
      "capture",
      "cancel",
      "payout",
    ])
    .optional(),
  limit: z.coerce.number().int().min(1).max(50).default(50),
  state: z.enum(statuses).optional(),
  currency: Currency.optional(),
  search: z
    .string()
    .regex(/^[a-f0-9-]{1,36}$/i)
    .optional(),
  provider: Provider.optional(),
});

export const SeriesQuery = z.strictObject({
  days: z.enum(["7", "14", "30"]).default("30"),
  currency: Currency.default("EUR"),
});
export const ActivityQuery = z.strictObject({ status: Delivery.optional() });
