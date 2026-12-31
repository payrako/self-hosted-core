import { z } from "zod";
import type { AccessKeys } from "../application/live";
import type { LiveRefundGateway, RefundProof } from "../application/refunds";
import type { exchange } from "./live-hosted";
type Call = (
  k: AccessKeys,
  path: string,
  body?: object,
  attempt?: string,
  timeout?: number,
) => ReturnType<typeof exchange>;
const identifier = z.string().regex(/^[a-zA-Z0-9]{8,80}$/);
const accepted = z.object({
  merchantAccount: z.string(),
  reference: z.uuid(),
  paymentPspReference: identifier,
  pspReference: identifier,
  amount: z.object({ value: z.int(), currency: z.string() }),
  status: z.literal("received"),
});
export function adyenRefunds(call: Call): LiveRefundGateway {
  return {
    needsCaptureProof: true,
    async prepare(keys, t) {
      if (
        keys.merchantAccount !== keys.storeId ||
        !t.captured ||
        !identifier.safeParse(t.captured).success
      )
        return;
      return t.captured;
    },
    async send(keys, o) {
      const r = await call(
        keys,
        "payments/" + encodeURIComponent(o.original) + "/refunds",
        {
          merchantAccount: keys.storeId,
          amount: { currency: o.currency, value: o.amount },
          reference: o.id,
        },
        o.id,
      );
      const payload = accepted.safeParse(r.data);
      if (!payload.success)
        return {
          status: [400, 401, 403, 404].includes(r.status)
            ? "failed"
            : "unknown",
        };
      const a = payload.data;
      if (
        a.merchantAccount !== keys.storeId ||
        a.paymentPspReference !== o.original ||
        a.reference !== o.id ||
        a.amount.value !== o.amount ||
        a.amount.currency !== o.currency
      )
        return { status: "unknown" };
      return { status: "pending", external: a.pspReference };
    },
  };
}
// Only the fields authenticated by the Standard webhook HMAC can be financial evidence.
export function adyenEvidence(item: {
  pspReference: string;
  originalReference?: string | null;
  merchantReference: string;
  amount: { currency: string; value: number };
  eventCode: string;
  success: string;
}): RefundProof | undefined {
  const success = item.success === "true",
    code = item.eventCode;
  const original =
    code === "AUTHORISATION" ? item.pspReference : item.originalReference;
  if (
    !original ||
    original.length > 80 ||
    item.merchantReference.length > 128 ||
    !/^([A-Z]{3})$/.test(item.amount.currency)
  )
    return;
  const event =
    code === "AUTHORISATION" && success
      ? "authorized"
      : code === "CAPTURE" && success
        ? "captured"
        : code === "REFUND"
          ? success
            ? "accepted"
            : "failed"
          : code === "REFUND_FAILED"
            ? "failed"
            : code === "REFUNDED_REVERSED" && success
              ? "reversed"
              : [
                    "CAPTURE_FAILED",
                    "CHARGEBACK",
                    "NOTIFICATION_OF_CHARGEBACK",
                  ].includes(code)
                ? "blocked"
                : null;
  if (!event) return;
  return {
    kind: "refund",
    event,
    original,
    external: item.pspReference,
    reference: item.merchantReference,
    amount: item.amount.value,
    currency: item.amount.currency,
  };
}
