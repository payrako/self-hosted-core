import { assert } from "../../../shared-kernel/rules";
import type {
  AttemptIdentity,
  LiveResult,
  LiveConnector,
  Pending,
} from "../../connectors/public-api";

export type Scope = { tenant: string; provider: string };
export type Order = {
  amount: number;
  method: string;
  phone?: string;
  currency: AttemptIdentity["currency"];
  orderId: string;
};
export type Collection = Scope & {
  id: string;
  attempt: string;
  currency: AttemptIdentity["currency"];
  renewal?: boolean;
  lookupHint?: string | null;
  storeId: string;
  version: number;
  orderId: string;
  amount: number;
  method: string;
  reference: string;
  status: LiveResult["status"];
  requestId: string | null;
  reason: string | null;
  createdAt: Date;
  checkAfter: Date | null;
  checkFailures?: number;
  nextAction?: Pending["nextAction"];
};
export const open = (item: Collection) =>
  item.status === "unknown" || item.status === "pending";
export function identity(c: Collection): AttemptIdentity {
  return {
    tenant: c.tenant,
    provider: c.provider,
    amount: c.amount,
    currency: c.currency,
    id: c.attempt,
    operation: c.id,
  };
}
export function validateOrder(
  order: Order,
  max: number,
  gateway: Pick<
    LiveConnector,
    "methods" | "currencies" | "phonePattern" | "minAmount"
  >,
) {
  assert(
    Number.isSafeInteger(order.amount) &&
      order.amount >= gateway.minAmount &&
      gateway.currencies.includes(order.currency) &&
      order.amount <= max &&
      gateway.methods.includes(order.method),
    "invalid_request",
  );
  if (gateway.phonePattern)
    assert(
      order.phone && new RegExp(gateway.phonePattern).test(order.phone),
      "invalid_phone",
    );
  else assert(order.phone === undefined, "invalid_request");
}
// A webhook may have won the race with the original POST or a later GET.
export function transition(
  c: Collection,
  outcome: LiveResult,
  now: Date,
  reason?: string,
  retry = 60,
): Collection {
  if (!open(c)) return c;
  const { status } = outcome;
  const requestId =
    status === "confirmed" || status === "pending"
      ? outcome.reference
      : status === "declined" && "reference" in outcome
        ? outcome.reference
        : c.requestId;
  assert(!c.requestId || requestId === c.requestId, "inconsistent_outcome");
  const delay = status === "pending" ? outcome.retryAfterSeconds : retry;
  const checkAfter =
    (requestId || c.lookupHint) &&
    (status === "pending" || status === "unknown")
      ? new Date(now.getTime() + Math.max(1, delay) * 1000)
      : null;
  return {
    ...c,
    status,
    requestId,
    checkAfter,
    reason:
      status === "rejected"
        ? outcome.reason
        : status === "unknown"
          ? (reason ?? "unverified")
          : null,
    nextAction:
      status === "pending" && now.getTime() - c.createdAt.getTime() < 1800000
        ? (outcome.nextAction ??
          (c.method === "hosted" ? undefined : c.nextAction))
        : undefined,
  };
}
