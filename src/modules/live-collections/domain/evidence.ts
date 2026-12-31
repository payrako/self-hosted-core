import type {
  VerifiedOutcome,
  LookupNotice,
} from "../../connectors/public-api";
import { open, type Collection } from "./collection";

export type Discrepancy =
  | "amount"
  | "currency"
  | "store"
  | "attempt"
  | "reference"
  | "method"
  | "terminal"
  | "event";
export type Verdict =
  | {
      outcome:
        "scheduled" | "confirmed" | "unchanged" | "unmatched" | "missing";
      discrepancy?: never;
    }
  | { outcome: "conflict"; discrepancy: Discrepancy };
const conflict = (discrepancy: Discrepancy): Verdict => ({
  outcome: "conflict",
  discrepancy,
});

export function assess(
  item: Collection | undefined,
  storeId: string,
  proof: VerifiedOutcome | LookupNotice,
): Verdict {
  if (!item) return { outcome: "unmatched" };
  if (item.storeId !== storeId) return conflict("store");
  if (item.currency !== proof.currency) return conflict("currency");
  if (item.amount !== proof.amount) return conflict("amount");
  if (proof.attempt !== undefined && item.attempt !== proof.attempt)
    return conflict("attempt");

  if ("outcome" in proof) {
    if (item.tenant !== proof.tenant || item.provider !== proof.provider)
      return conflict("store");
    if (item.method !== proof.paymentMethod) return conflict("method");
    if (
      proof.outcome !== "succeeded" ||
      item.id !== proof.operation ||
      item.attempt !== proof.attempt ||
      (item.requestId && item.requestId !== proof.reference)
    )
      return conflict("reference");
    if (item.status === "confirmed") return { outcome: "unchanged" };
    return open(item) ? { outcome: "confirmed" } : conflict("terminal");
  }
  if (item.method !== "hosted") return conflict("method");
  if (
    item.reference !== proof.reference ||
    (item.requestId && proof.requestId && proof.requestId !== item.requestId)
  )
    return conflict("reference");
  if (!open(item)) return { outcome: "unchanged" };
  return {
    outcome:
      item.requestId || proof.requestId || item.lookupHint
        ? "scheduled"
        : "missing",
  };
}
