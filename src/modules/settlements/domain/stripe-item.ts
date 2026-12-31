import type { Line } from "./model";
import { assert } from "../../../shared-kernel/rules";

const categories = new Map<string, Line["kind"]>([
  ["charge", "payment"],
  ["refund", "refund"],
  ["dispute", "chargeback"],
  ["fee", "fee"],
  ["adjustment", "adjustment"],
]);

// The itemized report and balance transactions API represent stand-alone
// processor fees as debits. Represent those once, as a positive expense.
export function stripeItem(category: string, item: Omit<Line, "kind">): Line {
  const kind = categories.get(category);
  assert(kind, "settlement_unsupported");
  const { gross, fee, net } = item;
  if (kind === "fee") assert(gross - fee === net, "settlement_amount");
  return {
    kind,
    item: item.item,
    paymentRef: item.paymentRef,
    ...(kind === "refund" && item.refundRef
      ? {
          refundRef: item.refundRef,
          ...(item.originalRef ? { originalRef: item.originalRef } : {}),
        }
      : {}),
    gross: kind === "fee" ? 0 : gross,
    fee: kind === "fee" ? -net : fee,
    net,
  };
}
