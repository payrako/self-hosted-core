import { z } from "zod";
import { RefundBalance, RefundView, RefundStatus } from "./refunds";
import { countries } from "./access";
import { order, proof } from "./live";
const id = z.uuid(),
  date = z.iso.datetime(),
  revision = z.int().positive(),
  code = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{1,47}$/);
const label = (n: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(n)
    .regex(/^[\x20-\x7E\u00A0-\u00FFŒœŸ’–—€]+$/);
const name = label(64),
  currency = z.enum(["EUR", "USD", "XOF"]),
  provider = z.enum(["stripe", "adyen", "jeko"]),
  mode = z.enum(["prorate", "next_cycle"]);
const item = z.strictObject({ name, code });
const price = item.extend({
  productId: id,
  currency,
  cadence: z.enum(["once", "week", "month", "year"]),
  amount: revision.max(10000000),
  taxBps: z.int().min(0).max(10000),
  trialDays: z.int().min(0).max(365),
});
const product = item.extend({ id, archived: z.boolean() }),
  plan = price.extend({ id, product: name, archived: z.boolean() });
const profile = z.strictObject({
  company: name,
  address: label(140),
  registration: label(60),
  locale: z.enum(["fr", "en"]),
  channelId: id.nullable(),
  days: z.array(revision.max(30)).max(4),
});
const customer = z.strictObject({
  name,
  address: label(140),
  taxId: label(60).optional(),
  email: z.email().max(254).optional(),
  phone: z
    .string()
    .regex(/^\+[1-9][0-9]{7,14}$/)
    .optional(),
  notify: z.literal(true).optional(),
});
const country = z
    .string()
    .regex(/^[A-Z]{2}$/)
    .refine((c) => countries.includes(c)),
  category = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/),
  pricing = z.enum(["inclusive", "exclusive"]);
const taxInput = z.strictObject({
  country,
  category,
  version: z.int().nonnegative(),
  label: label(32),
  taxBps: z.int().min(0).max(10000),
  treatment: z.enum(["taxable", "exempt", "reverse_charge"]),
  basis: label(100).optional(),
  enabled: z.boolean(),
});
const rule = taxInput.extend({ id, version: revision });
export const Basket = z.strictObject({
  country,
  lines: z
    .array(
      z.strictObject({
        planId: id,
        quantity: revision.max(10000),
        category,
        version: revision,
        pricing,
      }),
    )
    .min(1)
    .max(20),
});
const amounts = {
  net: z.int().nonnegative(),
  tax: z.int().nonnegative(),
  total: revision,
};
const line = z.strictObject({
  ...amounts,
  line: revision,
  description: label(132),
  quantity: revision,
  unitAmount: revision,
  pricing,
  taxBps: z.int(),
  planId: id.optional(),
  rule: rule.optional(),
});
export const Breakdown = z.strictObject({
  country,
  currency,
  lines: z.array(line),
  ...amounts,
});
const creditKind = z.enum(["before_payment", "after_payment"]);
const credit = z.strictObject({
  invoiceId: id,
  kind: creditKind,
  expectedCredited: z.int().min(0).max(10000000),
  reason: label(120),
  closeAgreement: z.literal(true).optional(),
  refund: z.literal(true).optional(),
  lines: z
    .array(
      z.strictObject({
        line: revision.max(20),
        amount: revision.max(10000000),
      }),
    )
    .min(1)
    .max(20),
});
const noteSummary = z.strictObject({
  id,
  number: z.string(),
  issuedAt: date,
  total: revision,
});
export const CreditNote = noteSummary.extend({
  refunds: z.array(RefundView).max(10).optional(),
  invoiceId: id,
  invoiceNumber: z.string(),
  currency,
  kind: creditKind,
  reason: label(120),
  ...amounts,
  lines: z.array(z.strictObject({ line: revision, ...amounts })),
});
const sale = z.strictObject({
  planId: id,
  provider,
  method: z.enum(["hosted", "wave", "orange", "mtn", "moov", "djamo"]),
  reference: order.orderId,
  customer,
  basket: Basket.optional(),
  cycles: z.int().min(2).max(600).optional(),
});
const change = z.strictObject({
  subscriptionId: id,
  planId: id,
  revision,
  mode,
});
const quote = change.extend({
  id,
  name,
  amount: revision,
  previous: revision,
  adjustment: z.int(),
  total: revision,
  effectiveAt: date,
  expiresAt: date,
});
export const BillingCommand = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("tax"), input: taxInput }),
  z.strictObject({ action: z.literal("credit"), input: credit }),
  z.strictObject({
    action: z.literal("refundCredit"),
    input: z.strictObject({
      invoiceId: id,
      noteId: id,
      expectedAmount: revision.max(10000000),
      currency,
      retryOf: id.optional(),
    }),
  }),
  z.strictObject({ action: z.literal("product"), input: item }),
  z.strictObject({ action: z.literal("plan"), input: price }),
  z.strictObject({
    action: z.literal("archive"),
    input: z.strictObject({ kind: z.enum(["product", "plan"]), id }),
  }),
  z.strictObject({ action: z.literal("enroll"), input: sale }),
  z.strictObject({ action: z.literal("quote"), input: change }),
]);
export const BillingResult = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("tax"), rule }),
  z.strictObject({ action: z.literal("credit"), creditNote: CreditNote }),
  z.strictObject({ action: z.literal("refundCredit"), creditNote: CreditNote }),
  z.strictObject({ action: z.literal("product"), product }),
  z.strictObject({ action: z.literal("plan"), plan }),
  z.strictObject({ action: z.literal("archive"), id }),
  z.strictObject({
    action: z.literal("enroll"),
    id,
    reference: order.orderId,
    revision,
    status: z.string(),
    url: z.url().nullable(),
  }),
  z.strictObject({ action: z.literal("quote"), quote }),
]);
const agreement = z.strictObject({
  id,
  reference: order.orderId,
  provider,
  revision,
  status: z.string(),
  paid: z.int().nonnegative(),
  planId: id,
  adjustment: z.int(),
  pending: z.boolean(),
  basketTotal: revision.optional(),
  trialUntil: date.nullable(),
  nextDue: date.nullable(),
});
const status = z.enum([
  "open",
  "processing",
  "overdue",
  "review",
  "authorized",
  "paid",
  "void",
]);
const summary = z.strictObject({
  id,
  number: z.string(),
  status,
  total: revision,
  issuedAt: date,
});
const invoice = summary.extend({
  breakdown: Breakdown.optional(),
  credited: z.int().nonnegative().optional(),
  balance: z.int().nonnegative().optional(),
  amountDue: z.int().nonnegative().optional(),
  mixedRates: z.boolean().optional(),
  reference: order.orderId,
  subscriptionId: id,
  paymentId: id.nullable(),
  cycle: revision,
  provider,
  dueAt: date,
  periodEnd: date.nullable(),
  product: name,
  plan: name,
  currency,
  amount: revision,
  adjustment: z.int(),
  taxBps: z.int(),
  tax: z.int(),
  net: z.int(),
});
export const InvoiceDetail = z.strictObject({
  lines: z.array(
    line.extend({
      credited: z.int(),
      creditedTax: z.int(),
      remaining: z.int(),
    }),
  ),
  creditNotes: z.array(CreditNote),
  refundEligibility: RefundBalance.pick({
    remaining: true,
    blocked: true,
    otherFlow: true,
  }).optional(),
  invoice,
  reminders: z.array(
    z.strictObject({
      id,
      days: revision,
      dueAt: date,
      state: z.enum([
        "queued",
        "sending",
        "sent",
        "failed",
        "uncertain",
        "cancelled",
      ]),
      failure: z.string().nullable(),
    }),
  ),
});
export const InvoicePdf = z.strictObject({
  filename: z.string(),
  contentType: z.literal("application/pdf"),
  base64: z.string(),
});
export const InvoicePage = z.strictObject({
  data: z.array(invoice),
  nextCursor: id.nullable(),
});
export const Catalog = z.strictObject({
  taxRules: z.array(rule),
  products: z.array(product),
  plans: z.array(plan),
  agreements: z.array(agreement),
  nextCursor: id.nullable(),
});
export const BillingPanel = Catalog.extend({
  invoices: InvoicePage,
  channels: z.array(
    z.strictObject({
      id,
      provider: z.string(),
      medium: z.enum(["email", "sms"]),
      version: revision,
      sender: z.string(),
    }),
  ),
  version: z.int(),
  channelVersion: revision.nullable(),
  profile: profile.nullable(),
  enabled: z.boolean(),
  available: z.boolean(),
  paused: z.boolean(),
  providers: z.array(provider),
  mfa: z.boolean(),
});
export const CatalogQuery = z.strictObject({
  reference: order.orderId.optional(),
  after: id.optional(),
});
export const InvoiceQuery = CatalogQuery.extend({
  status: status.optional(),
  limit: z
    .string()
    .regex(/^(?:[1-9]|[1-4][0-9]|50)$/)
    .optional(),
});
export const BillingAdmin = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("preview"), basket: Basket }),
  z.strictObject({ action: z.literal("creditPdf"), id, noteId: id }),
  CatalogQuery.extend({ action: z.literal("catalog") }),
  InvoiceQuery.extend({ action: z.literal("search") }),
  z.strictObject({ action: z.literal("detail"), id }),
  z.strictObject({ action: z.literal("pdf"), id }),
  z.strictObject({
    action: z.literal("settings"),
    enabled: z.boolean(),
    version: z.int().nonnegative(),
    profile,
    consent: z.literal(true),
    ...proof,
  }),
  z.strictObject({
    action: z.literal("write"),
    key: id,
    command: BillingCommand,
    consent: z.literal(true),
    ...proof,
  }),
]);
export const BillingReply = z.union([
  Breakdown,
  Catalog,
  InvoicePage,
  InvoiceDetail,
  InvoicePdf,
  BillingResult,
  z.strictObject({ ok: z.literal(true) }),
]);
export const BillingPayer = z.strictObject({
  reminders: z.boolean(),
  product: name,
  plan: name,
  trialDays: z.int(),
  trialUntil: date.nullable(),
  once: z.boolean(),
  adjustment: z.int(),
  total: z.int().nonnegative(),
  proposal: quote.nullable(),
  invoices: z.array(
    summary.extend({
      creditNotes: z
        .array(noteSummary.extend({ refundStatus: RefundStatus.optional() }))
        .optional(),
    }),
  ),
  breakdown: Breakdown.optional(),
  credit: z.int().nonnegative().optional(),
});
