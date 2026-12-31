import { assert } from "../../../shared-kernel/rules";
import type { RefundAnswer, RefundOrder } from "../../connectors/public-api";

export type Intent = Pick<RefundOrder, "paymentId" | "reason" | "currency"> & {
  reference: string;
  amount?: number;
};
export type Refund = RefundOrder & {
  reference: string;
  requested: number | null;
  creditNoteId: string | null;
  provider: string;
  store: string;
  external: string | null;
  status: RefundAnswer["status"];
  revision: number;
  createdAt: Date;
  updatedAt: Date;
};
export type Target = {
  id: string;
  orderId: string;
  amount: number;
  currency: string;
  store: string;
  provider: string;
  status: string;
  refunded: number;
  reserved: number;
  captured: string | null;
  disputed: boolean;
  reported: number;
  linked: boolean;
  unlinked: boolean;
  connected: boolean;
  webhook: boolean;
};
export type Settings = {
  version: number;
  enabled: boolean;
  destinationVersion: number | null;
  subscribed: boolean;
};
export function balance(
  t: Target,
  supported: boolean,
  requiresCapture: boolean,
  enabled: boolean,
  fromCredit = false,
) {
  const remaining = Math.max(0, t.amount - t.refunded - t.reserved);
  const otherFlow = fromCredit ? t.unlinked : t.linked;
  const blocked = !supported
    ? "unsupported"
    : t.status !== "confirmed"
      ? "unconfirmed"
      : t.disputed || t.reported > t.refunded
        ? "review"
        : t.reserved > 0
          ? "pending"
          : remaining === 0
            ? "complete"
            : otherFlow
              ? "review"
              : !t.connected
                ? "disconnected"
                : requiresCapture && (!t.webhook || !t.captured)
                  ? "capture_required"
                  : !enabled
                    ? "disabled"
                    : null;
  return {
    paymentId: t.id,
    orderId: t.orderId,
    amount: t.amount,
    currency: t.currency,
    provider: t.provider,
    refunded: t.refunded,
    reserved: t.reserved,
    remaining,
    ...(otherFlow &&
    blocked === "review" &&
    !t.disputed &&
    t.reported <= t.refunded
      ? { otherFlow: true as const }
      : {}),
    blocked,
  } as const;
}
export type Balance = ReturnType<typeof balance>;
export function amountDue(
  b: Balance,
  intent: Pick<Intent, "amount" | "currency">,
  expected?: number,
) {
  assert(!b.blocked, "refund_" + b.blocked);
  assert(intent.currency === b.currency, "refund_currency");
  if (expected !== undefined) assert(expected === b.remaining, "stale_version");
  const amount = intent.amount ?? b.remaining;
  assert(
    Number.isSafeInteger(amount) && amount > 0 && amount <= b.remaining,
    "refund_amount",
  );
  return amount;
}
export function replay(row: Refund, i: Intent) {
  assert(
    row.paymentId === i.paymentId &&
      row.reference === i.reference &&
      row.requested === (i.amount ?? null) &&
      row.reason === i.reason &&
      row.currency === i.currency,
    "idempotency_conflict",
  );
  return summary(row);
}
export function summary(r: Refund): import("./credit").RefundSummary {
  const {
    id,
    reference,
    paymentId,
    provider,
    currency,
    amount,
    reason,
    status,
    revision,
    createdAt,
    updatedAt,
  } = r;
  return {
    id,
    environment: "live" as const,
    ...(r.creditNoteId ? { creditNoteId: r.creditNoteId } : {}),
    reference,
    paymentId,
    provider,
    currency,
    amount,
    reason,
    status,
    revision,
    createdAt: createdAt.toISOString(),
    updatedAt: updatedAt.toISOString(),
  };
}
// Later failures/reversals override an acceptance. Stale responses cannot reopen a final failure.
export function apply(r: Refund, answer: RefundAnswer) {
  if (r.external && answer.external && r.external !== answer.external) return;
  const { status } = answer;
  if (status === "unknown" || r.status === "reversed" || r.status === "failed")
    return;
  if (status === "pending" && r.status !== "unknown" && r.status !== "pending")
    return;
  if (status === "accepted" && r.status === "succeeded") return;
  if (r.status === status && (!answer.external || r.external)) return;
  return { status, external: answer.external ?? r.external };
}
