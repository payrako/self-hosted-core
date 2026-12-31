import { z } from "zod";
import { RefundStatus } from "./refunds";
import { proof } from "./live";

const text = z.string(),
  nullable = text.nullable(),
  id = z.uuid(),
  n = z.int(),
  flag = z.boolean();
const currency = z.enum(["XOF", "EUR", "USD"]);
const account = { provider: text.min(1).max(48), store: text.min(1).max(128) };
const rate = z.strictObject({
  ...account,
  currency,
  effective: z.iso.date().regex(/^20/),
  bps: n.min(0).max(10000),
  fixed: n.min(0).max(100000000),
});
const csv = text.min(1).max(262144);
const file = z.union([
  z.strictObject({ source: z.literal("bank"), csv }),
  z.strictObject({
    source: z.enum(["standard", "stripe", "adyen"]),
    ...account,
    csv,
  }),
]);
const reason = text
  .trim()
  .min(5)
  .max(180)
  .regex(/^[^\p{Cc}\p{Cf}]+$/u);
const search = text.trim().min(1).max(128).optional();
export const SettlementCommand = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("history"),
    section: z.enum([
      "payouts",
      "refunds",
      "payments",
      "bank",
      "imports",
      "rates",
      "audit",
    ]),
    month: text.regex(/^20\d{2}-(0[1-9]|1[0-2])$/),
    currency,
    page: n.min(0).max(100000),
    provider: account.provider.optional(),
    search,
  }),
  z.strictObject({ action: z.literal("detail"), id, entry: search }),
  z.strictObject({ action: z.literal("preview"), file }),
  z.strictObject({
    action: z.literal("import"),
    file,
    digest: text.regex(/^[a-f0-9]{64}$/),
    ...proof,
  }),
  z.strictObject({ action: z.literal("rate"), rate, ...proof }),
  z.strictObject({
    action: z.literal("retire"),
    kind: z.enum(["import", "rate"]),
    id,
    reason,
    ...proof,
  }),
  z.strictObject({
    action: z.literal("link"),
    id,
    credit: id.nullable(),
    reason,
    ...proof,
  }),
]);
const credit = z.object({
  id,
  entry: text,
  reference: nullable,
  currency,
  amount: n,
  date: text,
});
const entry = credit.extend({
  payout: nullable,
  ambiguous: flag,
  changed: flag.optional(),
});
const payment = z.object({
  id,
  orderId: text,
  status: text,
  currency,
  amount: n,
});
export const settlementIssue = z.enum([
  "refund_unknown",
  "refund_duplicate",
  "refund_payment",
  "refund_amount",
  "refund_state",
  "refund_credit",
  "unknown_payment",
  "not_confirmed",
  "currency",
  "amount",
  "fee",
  "math",
  "missing_rate",
  "payout_total",
  "bank_amount",
  "bank_currency",
  "bank_date",
  "ambiguous",
  "source_changed",
  "unpriced_fee",
  "missing_credit",
  "adjustment",
]);
const issues = z.array(settlementIssue);
const item = z.object({
  item: text,
  kind: z.enum(["payment", "refund", "chargeback", "fee", "adjustment"]),
  paymentRef: nullable,
  refundRef: nullable.optional(),
  refund: z
    .object({
      id,
      status: RefundStatus,
      noteId: id.nullable(),
      noteNumber: nullable,
    })
    .nullable()
    .optional(),
  payment: payment.nullable(),
  gross: n,
  fee: n,
  net: n,
  expected: n.nullable(),
  issues,
});
const schedule = rate.extend({ id });
const figures = { gross: n, fees: n, adjustments: n, net: n, declared: n };
const payout = z.object({
  id,
  payout: text,
  reference: text,
  ...account,
  currency,
  date: text,
  ...figures,
  rate: schedule.nullable(),
  credit: credit.nullable(),
  manual: flag,
  ambiguous: flag,
  status: z.enum(["matched", "waiting", "review"]),
  issues,
  variance: n.nullable(),
  feeDelta: n.nullable(),
});
export const ReconciliationQuery = z.strictObject({
  paymentId: id.optional(),
  refundId: id.optional(),
  creditNoteId: id.optional(),
  invoiceId: id.optional(),
  after: id.optional(),
  limit: z
    .string()
    .regex(/^(?:[1-9]|1[0-9]|20)$/)
    .optional(),
});
const bankEvidence = z.strictObject({
  date: z.iso.date(),
  currency,
  amount: n.positive(),
  manual: flag,
});
const payoutEvidence = z.strictObject({
  payoutId: id,
  payout: text,
  date: z.iso.date(),
  currency,
  declared: n.positive(),
  net: n,
  line: text,
  debit: n.positive(),
  fee: n,
  bank: bankEvidence.nullable(),
});
const reconciliation = z.strictObject({
  id,
  createdAt: z.iso.datetime({ offset: true }),
  provider: text,
  currency,
  amount: n.positive(),
  paymentId: id.nullable(),
  orderId: nullable,
  refund: z
    .strictObject({ id, reference: text, status: RefundStatus })
    .nullable(),
  creditNote: z
    .strictObject({
      id,
      number: text,
      invoiceId: id,
      invoiceNumber: text,
      kind: z.enum(["before_payment", "after_payment"]),
    })
    .nullable(),
  status: z.enum([
    "document_only",
    "awaiting_provider",
    "awaiting_statement",
    "awaiting_bank",
    "matched",
    "review",
    "failed",
    "reversed",
  ]),
  issues,
  settlement: payoutEvidence.nullable(),
});
export const ReconciliationPage = z.strictObject({
  data: z.array(reconciliation),
  nextCursor: id.nullable(),
});
const consoleReconciliation = reconciliation.extend({
  settlement: payoutEvidence
    .extend({ bank: bankEvidence.extend({ entry: text }).nullable() })
    .nullable(),
});
export const SettlementSnapshot = z.object({
  kind: z.literal("snapshot"),
  paused: flag,
  more: flag,
  accounts: z.array(z.object(account)),
  totals: z.object({ ...figures, count: n, paired: n, received: n }),
  refunds: z.array(consoleReconciliation).optional(),
  payouts: z.array(payout.extend({ count: n })),
  credits: z.array(entry),
  payments: z.array(payment.extend({ ...account, created: text })),
  rates: z.array(schedule),
  imports: z.array(
    z.object({
      id,
      source: text,
      provider: nullable,
      count: n,
      created: text,
      retired: nullable,
    }),
  ),
  audit: z.array(
    z.object({
      id,
      actor: id,
      action: text,
      target: id,
      reason: nullable,
      related: id.nullable(),
      created: text,
    }),
  ),
});
export const SettlementReply = z.discriminatedUnion("kind", [
  SettlementSnapshot,
  payout.extend({
    kind: z.literal("detail"),
    lines: z.array(item),
    candidates: z.array(entry),
  }),
  z.object({
    kind: z.literal("preview"),
    digest: text,
    rows: n,
    unknown: n,
    totals: z.array(z.object({ currency, amount: n, fees: n, count: n })),
    sample: z.array(
      z.object({ reference: text, date: text, currency, amount: n }),
    ),
  }),
  z.object({ kind: z.literal("saved"), id, duplicate: flag }),
  z.object({ kind: z.literal("ok") }),
]);
