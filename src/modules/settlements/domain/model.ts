import { assert } from "../../../shared-kernel/rules";

export type Currency = "XOF" | "EUR" | "USD";
export type Account = { provider: string; store: string };
export type Credit = {
  entry: string;
  reference: string | null;
  date: string;
  currency: Currency;
  amount: number;
};
export type Line = {
  item: string;
  kind: "payment" | "refund" | "chargeback" | "fee" | "adjustment";
  paymentRef: string | null;
  refundRef?: string;
  originalRef?: string;
  gross: number;
  fee: number;
  net: number;
};
export type Batch = {
  payout: string;
  reference: string;
  date: string;
  currency: Currency;
  declared: number;
  items: Line[];
};
export type Figures = {
  gross: number;
  fees: number;
  adjustments: number;
  net: number;
};
export type Payment = {
  id: string;
  orderId: string;
  status: string;
  currency: string;
  amount: number;
};
export type Tariff = { bps: number; fixed: number };
export type Rate = Account & Tariff & { currency: Currency; effective: string };
export type MatchedRefund = {
  id: string;
  paymentId: string;
  currency: Currency;
  amount: number;
  status: string;
  noteId: string | null;
  noteNumber: string | null;
  originalMatches: boolean;
  creditMatches: boolean;
  duplicate: boolean;
};
export type LoadedLine = Line & {
  payment: Payment | null;
  exceeded?: boolean;
  refund?: MatchedRefund | null;
};
export type Issue =
  | "refund_unknown"
  | "refund_duplicate"
  | "refund_payment"
  | "refund_amount"
  | "refund_state"
  | "refund_credit"
  | "unknown_payment"
  | "not_confirmed"
  | "currency"
  | "amount"
  | "fee"
  | "math"
  | "missing_rate"
  | "payout_total"
  | "bank_amount"
  | "bank_currency"
  | "bank_date"
  | "ambiguous"
  | "missing_credit"
  | "source_changed"
  | "unpriced_fee"
  | "adjustment";
export type Incoming =
  | { source: "bank"; credits: Credit[] }
  | ({ source: "standard" | "stripe" | "adyen"; batches: Batch[] } & Account);
export function integer(value: number) {
  assert(Number.isSafeInteger(value), "settlement_amount");
  return value;
}
export function figures(items: Line[]): Figures {
  const total = { gross: 0, fees: 0, adjustments: 0, net: 0 };
  for (const x of items) {
    if (x.kind === "payment") total.gross = integer(total.gross + x.gross);
    else total.adjustments = integer(total.adjustments + x.gross);
    total.fees = integer(total.fees + x.fee);
    total.net = integer(total.net + x.net);
  }
  return total;
}
export function expectedFee(gross: number, rate: Tariff) {
  return integer(
    Number((BigInt(gross) * BigInt(rate.bps) + 5000n) / 10000n) + rate.fixed,
  );
}
export function inspectLine(
  line: LoadedLine,
  currency: Currency,
  rate: Tariff | null,
) {
  const issues: Issue[] = [];
  let expected: number | null = null;
  if (integer(line.gross - line.fee) !== line.net) issues.push("math");
  const { payment: p, kind } = line;
  if (kind === "payment" || kind === "refund" || kind === "chargeback") {
    if (!p) issues.push("unknown_payment");
    else {
      if (p.status !== "confirmed") issues.push("not_confirmed");
      if (p.currency !== currency) issues.push("currency");
      if (
        kind === "payment"
          ? p.amount !== line.gross
          : line.exceeded || p.amount < -line.gross
      )
        issues.push("amount");
    }
  }
  if (kind === "refund") {
    const r = line.refund;
    if (!r) {
      if (!issues.length) issues.push("refund_unknown");
    } else {
      if (r.duplicate) issues.push("refund_duplicate");
      if (!r.originalMatches || r.paymentId !== p?.id)
        issues.push("refund_payment");
      if (r.currency !== currency || r.amount !== -line.gross)
        issues.push("refund_amount");
      if (r.status !== "accepted" && r.status !== "succeeded")
        issues.push("refund_state");
      if (!r.creditMatches) issues.push("refund_credit");
    }
  }
  if (kind === "payment") {
    if (!rate) issues.push("missing_rate");
    else {
      expected = expectedFee(line.gross, rate);
      if (expected !== line.fee) issues.push("fee");
    }
  }
  if (kind !== "payment" && line.fee !== 0) issues.push("unpriced_fee");
  if (kind === "adjustment") issues.push("adjustment");
  return { ...line, expected, issues };
}
export type Pair = Omit<Batch, "items"> &
  Figures &
  Account & {
    id: string;
    credit: (Credit & { id: string }) | null;
    ambiguous: boolean;
    manual: boolean;
    sourceChanged?: boolean;
    rate: (Rate & { id: string }) | null;
  };
export function withinWindow(issued: string, booked: string) {
  const days = (Date.parse(booked) - Date.parse(issued)) / 86400000;
  return days >= -3 && days <= 14;
}
export function reconcile(p: Pair, items: LoadedLine[]) {
  const lines = items.map((line) => inspectLine(line, p.currency, p.rate));
  const issues = new Set<Issue>(lines.flatMap((l) => l.issues));
  if (
    p.net !== p.declared ||
    integer(p.gross + p.adjustments - p.fees) !== p.net
  )
    issues.add("payout_total");
  if (p.sourceChanged) issues.add("source_changed");
  if (!p.credit) issues.add(p.ambiguous ? "ambiguous" : "missing_credit");
  else {
    if (p.credit.currency !== p.currency) issues.add("bank_currency");
    else if (p.credit.amount !== p.declared) issues.add("bank_amount");
    if (!p.manual && !withinWindow(p.date, p.credit.date))
      issues.add("bank_date");
  }
  const variance =
    !p.sourceChanged && p.credit?.currency === p.currency
      ? integer(p.credit.amount - p.declared)
      : null;
  const feeDelta = p.rate
    ? lines.reduce(
        (sum, l) =>
          l.expected === null ? sum : integer(sum + l.fee - l.expected),
        0,
      )
    : null;
  const status: "review" | "matched" | "waiting" =
    issues.size === 0
      ? "matched"
      : issues.size === 1 && issues.has("missing_credit")
        ? "waiting"
        : "review";
  return { ...p, status, issues: [...issues], variance, feeDelta, lines };
}
