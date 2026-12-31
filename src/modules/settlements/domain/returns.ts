import type { reconcile, Currency, Issue } from "./model";

export type Subject = {
  id: string;
  createdAt: string;
  paymentId: string | null;
  orderId: string | null;
  provider: string;
  currency: Currency;
  amount: number;
  refund: {
    id: string;
    reference: string;
    status:
      "unknown" | "pending" | "accepted" | "succeeded" | "failed" | "reversed";
  } | null;
  creditNote: {
    id: string;
    number: string;
    kind: "before_payment" | "after_payment";
    invoiceId: string;
    invoiceNumber: string;
  } | null;
};
export type ReturnFilter = {
  paymentId?: string;
  refundId?: string;
  creditNoteId?: string;
  invoiceId?: string;
  month?: string;
  currency?: Currency;
  provider?: string;
  search?: string;
  limit: number;
  after?: string;
  offset?: number;
};
export type Evidence = {
  payoutId: string;
  payout: string;
  date: string;
  currency: Currency;
  declared: number;
  net: number;
  line: string;
  debit: number;
  fee: number;
  bank: {
    date: string;
    amount: number;
    currency: Currency;
    manual: boolean;
    entry?: string;
  } | null;
};
export type Reconciliation = Subject & {
  status:
    | "document_only"
    | "awaiting_provider"
    | "awaiting_statement"
    | "awaiting_bank"
    | "matched"
    | "review"
    | "failed"
    | "reversed";
  issues: Issue[];
  settlement: Evidence | null;
};
export type Page = { data: Reconciliation[]; nextCursor: string | null };
export type PayoutReview = ReturnType<typeof reconcile>;

// A bank credit confirms a batch net of refunds and fees. It is never
// compared with the individual refund, nor allocated as another debit.
export function trace(
  subject: Subject,
  matches: number,
  batch?: PayoutReview,
): Reconciliation {
  const { refund } = subject;
  function result(
    status: Reconciliation["status"],
    issues: Issue[] = [],
    settlement: Evidence | null = null,
  ): Reconciliation {
    return { ...subject, status, issues, settlement };
  }
  if (!refund) return result("document_only");
  if (matches > 1) return result("review", ["refund_duplicate"]);
  const status = refund.status;
  if (!matches) {
    if (status === "failed" || status === "reversed") return result(status);
    return result(
      status === "pending" || status === "unknown"
        ? "awaiting_provider"
        : "awaiting_statement",
    );
  }
  const line = batch?.lines.find((l) => l.refund?.id === refund.id);
  if (!batch || !line) return result("review", ["refund_unknown"]);
  const { credit } = batch;
  return result(
    batch.status === "waiting" ? "awaiting_bank" : batch.status,
    batch.issues,
    {
      payoutId: batch.id,
      payout: batch.payout,
      date: batch.date,
      currency: batch.currency,
      declared: batch.declared,
      net: batch.net,
      line: line.item,
      debit: -line.gross,
      fee: line.fee,
      bank: credit
        ? {
            entry: credit.entry,
            date: credit.date,
            amount: credit.amount,
            currency: credit.currency,
            manual: batch.manual,
          }
        : null,
    },
  );
}
