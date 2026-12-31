import { assert } from "../../../shared-kernel/rules";
import type {
  BasketInput,
  CreditInput,
  RefundCreditInput,
  TaxInput,
  Breakdown,
  NoteSummary,
  Money,
} from "./documents";
export type { Money } from "./documents";
export type Cadence = "week" | "month" | "year" | "once";
export type Product = {
  id: string;
  name: string;
  code: string;
  archived: boolean;
};
export type Price = {
  productId: string;
  name: string;
  code: string;
  cadence: Cadence;
  currency: Money;
  amount: number;
  taxBps: number;
  trialDays: number;
};
export type Plan = Price & { id: string; product: string; archived: boolean };
export type Customer = {
  name: string;
  address: string;
  taxId?: string;
  email?: string;
  phone?: string;
  notify?: true;
};
export type Profile = {
  company: string;
  address: string;
  registration: string;
  locale: "fr" | "en";
  channelId: string | null;
  days: number[];
};
export type Sale = {
  reference: string;
  planId: string;
  provider: "stripe" | "adyen" | "jeko";
  method: "hosted" | "mtn" | "orange" | "moov" | "wave" | "djamo";
  customer: Customer;
  basket?: BasketInput;
  cycles?: number;
};
export type Offer = {
  subscriptionId: string;
  planId: string;
  revision: number;
  mode: "prorate" | "next_cycle";
};
export type Command =
  | { action: "tax"; input: TaxInput }
  | { action: "credit"; input: CreditInput }
  | { action: "refundCredit"; input: RefundCreditInput }
  | { action: "product"; input: { code: string; name: string } }
  | { action: "plan"; input: Price }
  | { action: "archive"; input: { id: string; kind: "product" | "plan" } }
  | { action: "enroll"; input: Sale }
  | { action: "quote"; input: Offer };
export type Schedule = {
  cadence: Exclude<Cadence, "once">;
  provider: string;
  cycles?: number | null;
  id: string;
  reference: string;
  revision: number;
  paid: number;
  status: string;
  amount: number;
  currency: Money;
  method: string;
  nextDue: Date | null;
  paymentId: string | null;
  anchor: Date | null;
  expiresAt: Date;
};
export type Quote = {
  id: string;
  subscriptionId: string;
  planId: string;
  name: string;
  mode: Offer["mode"];
  amount: number;
  previous: number;
  adjustment: number;
  total: number;
  effectiveAt: string;
  expiresAt: string;
  revision: number;
};
export type Search = {
  reference?: string;
  after?: string;
  status?: string;
  limit?: number;
};
export type InvoiceState =
  "open" | "processing" | "overdue" | "review" | "authorized" | "paid" | "void";
export type Invoice = {
  breakdown?: Breakdown;
  credited?: number;
  balance?: number;
  amountDue?: number;
  mixedRates?: boolean;
  id: string;
  number: string;
  reference: string;
  subscriptionId: string;
  paymentId: string | null;
  cycle: number;
  provider: string;
  issuedAt: string;
  dueAt: string;
  periodEnd: string | null;
  status: InvoiceState;
  product: string;
  plan: string;
  currency: Money;
  amount: number;
  adjustment: number;
  taxBps: number;
  tax: number;
  net: number;
  total: number;
};
export type PayerInfo = {
  reminders: boolean;
  product: string;
  plan: string;
  trialDays: number;
  trialUntil: string | null;
  once: boolean;
  adjustment: number;
  total: number;
  proposal: Quote | null;
  breakdown?: Breakdown;
  credit?: number;
  invoices: (Pick<
    Invoice,
    "id" | "number" | "status" | "total" | "issuedAt"
  > & { creditNotes?: NoteSummary[] })[];
};
export type Cycle = {
  stopReminders(s: Schedule): Promise<void>;
  enabled(s: Schedule): Promise<boolean>;
  payer(s: Schedule): Promise<PayerInfo | undefined>;
  accepted(s: Schedule, id: string): Promise<number>;
  trialDays(s: Schedule): Promise<number>;
  amount(s: Schedule): Promise<number>;
  transition(s: Schedule, source: string): Promise<void>;
};

// Round a signed rational once, with half-units away from zero.
export function round(n: bigint, d: bigint) {
  assert(d > 0n, "invalid_period");
  return Number((n < 0n ? -1n : 1n) * (((n < 0n ? -n : n) + d / 2n) / d));
}
export function totals(amount: number, adjustment: number, taxBps: number) {
  const total = amount + adjustment;
  assert(
    [amount, adjustment, taxBps, total].every(Number.isSafeInteger) &&
      total > 0 &&
      taxBps >= 0 &&
      taxBps <= 10000,
    "invalid_amount",
  );
  const tax = round(BigInt(total) * BigInt(taxBps), 10000n + BigInt(taxBps));
  return { amount, adjustment, taxBps, tax, net: total - tax, total };
}
export function delta(
  previous: number,
  next: number,
  from: Date,
  until: Date,
  at: Date,
) {
  const span = until.getTime() - from.getTime(),
    left = until.getTime() - at.getTime();
  assert(span > 0 && left > 0 && left <= span, "invalid_period");
  return round(BigInt(next - previous) * BigInt(left), BigInt(span));
}
export function validatePrice(p: Price) {
  assert(
    p.amount >= (p.currency === "XOF" ? 1 : 50) && p.amount <= 10000000,
    "invalid_amount",
  );
  assert(p.cadence !== "once" || p.trialDays === 0, "invalid_trial");
}
export function validateSale(s: Sale, plan: Plan) {
  const { email, phone, notify } = s.customer;
  assert(notify ? !!email !== !!phone : !email && !phone, "invalid_reminders");
  assert(!plan.archived, "plan_archived");
  assert(plan.cadence !== "once" || s.cycles === undefined, "invalid_trial");
  const wallet = plan.currency === "XOF";
  assert(
    (s.provider === "jeko") === wallet && (s.method !== "hosted") === wallet,
    "invalid_provider",
  );
}
export function offer(
  id: string,
  s: Schedule,
  from: Plan,
  to: Plan,
  input: Offer,
  start: Date,
  now: Date,
): Quote {
  assert(
    s.status === "active" &&
      s.paid > 0 &&
      s.nextDue &&
      s.nextDue > now &&
      s.revision === input.revision,
    "stale_version",
  );
  assert(
    !to.archived &&
      from.productId === to.productId &&
      from.currency === to.currency &&
      from.cadence === to.cadence &&
      from.id !== to.id &&
      from.taxBps === to.taxBps &&
      from.cadence !== "once",
    "incompatible_plan",
  );
  const immediate = input.mode === "prorate";
  const adjustment = immediate
    ? delta(from.amount, to.amount, start, s.nextDue, now)
    : 0;
  const total = to.amount + adjustment;
  assert(
    total >= (to.currency === "XOF" ? 1 : 50) && total <= 10000000,
    "proration_limit",
  );
  return {
    id,
    subscriptionId: s.id,
    mode: input.mode,
    planId: to.id,
    name: to.name,
    amount: to.amount,
    previous: from.amount,
    adjustment,
    total,
    revision: s.revision,
    effectiveAt: (immediate ? now : s.nextDue).toISOString(),
    expiresAt: new Date(Math.min(+s.nextDue, +now + 900000)).toISOString(),
  };
}
