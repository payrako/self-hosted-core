import { intentId, renewalIntent } from "./stripe-recurring";
import { z } from "zod";
import type { AccessKeys } from "../application/live";
import type {
  LiveRefundGateway,
  RefundAnswer,
  RefundOrder,
} from "../application/refunds";
import { stripeSession } from "../application/hosted";
import type { exchange } from "./live-hosted";

type Call = (
  k: AccessKeys,
  path: string,
  body?: URLSearchParams,
  attempt?: string,
  timeout?: number,
) => ReturnType<typeof exchange>;
const charge = z.object({
  id: z.string().regex(/^ch_[a-zA-Z0-9]+$/),
  object: z.literal("charge"),
  livemode: z.literal(true),
  captured: z.literal(true),
  paid: z.literal(true),
  disputed: z.literal(false),
  amount_captured: z.int(),
  amount_refunded: z.int(),
  currency: z.string(),
  payment_intent: z.string(),
});
const paid = z.object({
  id: z.string(),
  object: z.literal("checkout.session"),
  mode: z.literal("payment"),
  livemode: z.literal(true),
  client_reference_id: z.uuid(),
  currency: z.string(),
  amount_total: z.int(),
  status: z.literal("complete"),
  payment_status: z.literal("paid"),
  metadata: z.object({
    payrako_attempt: z.uuid(),
    payrako_account: z.string(),
  }),
  payment_intent: z.object({
    id: z.string().regex(/^pi_[a-zA-Z0-9]+$/),
    status: z.literal("succeeded"),
    latest_charge: charge,
  }),
});
const refund = z.object({
  id: z.string().regex(/^re_[a-zA-Z0-9]+$/),
  object: z.literal("refund"),
  charge: z.string(),
  amount: z.int(),
  currency: z.string(),
  status: z.enum([
    "succeeded",
    "pending",
    "failed",
    "canceled",
    "requires_action",
  ]),
  metadata: z.object({ payrako_refund: z.uuid(), payrako_id: z.uuid() }),
});
function read(
  data: unknown,
  order: RefundOrder,
  expected?: string,
): RefundAnswer | undefined {
  const parsed = refund.safeParse(data);
  if (!parsed.success) return;
  const r = parsed.data;
  if (
    (expected && expected !== r.id) ||
    r.charge !== order.original ||
    r.currency !== order.currency.toLowerCase() ||
    r.amount !== order.amount ||
    r.metadata.payrako_refund !== order.id ||
    r.metadata.payrako_id !== order.paymentId
  )
    return;
  return {
    external: r.id,
    status:
      r.status === "canceled"
        ? "failed"
        : r.status === "requires_action"
          ? "pending"
          : r.status,
  };
}
export function stripeRefunds(call: Call): LiveRefundGateway {
  return {
    needsCaptureProof: false,
    async prepare(keys, t) {
      if (intentId.test(t.session)) {
        const result = renewalIntent
          .extend({ latest_charge: charge })
          .safeParse(
            (
              await call(
                keys,
                "/payment_intents/" + t.session + "?expand%5B%5D=latest_charge",
                undefined,
                undefined,
                5000,
              )
            ).data,
          );
        if (!result.success) return;
        const p = result.data,
          c = p.latest_charge;
        if (
          p.id === t.session &&
          p.metadata.payrako_id === t.id &&
          p.metadata.payrako_attempt === t.attempt &&
          p.metadata.payrako_account === keys.storeId &&
          p.status === "succeeded" &&
          p.amount === t.amount &&
          p.amount_received === p.amount &&
          p.currency === t.currency.toLowerCase() &&
          c.payment_intent === p.id &&
          c.currency === p.currency &&
          c.amount_captured === p.amount &&
          c.amount_refunded === t.refunded
        )
          return c.id;
        return;
      }
      if (!stripeSession.test(t.session)) return;
      const response = await call(
        keys,
        "/checkout/sessions/" +
          t.session +
          "?expand%5B%5D=payment_intent.latest_charge",
        undefined,
        undefined,
        5000,
      );
      const result = paid.safeParse(response.data);
      if (!result.success) return;
      const s = result.data,
        c = s.payment_intent.latest_charge;
      if (
        s.id !== t.session ||
        s.client_reference_id !== t.id ||
        s.metadata.payrako_attempt !== t.attempt ||
        s.metadata.payrako_account !== keys.storeId ||
        s.amount_total !== t.amount ||
        s.currency !== t.currency.toLowerCase() ||
        c.payment_intent !== s.payment_intent.id ||
        c.currency !== s.currency ||
        c.amount_captured !== t.amount ||
        c.amount_refunded !== t.refunded
      )
        return;
      return c.id;
    },
    async send(keys, o) {
      const result = await call(
        keys,
        "/refunds",
        new URLSearchParams({
          charge: o.original,
          amount: String(o.amount),
          reason: o.reason,
          "metadata[payrako_refund]": o.id,
          "metadata[payrako_id]": o.paymentId,
        }),
        o.id,
      );
      return (
        read(result.data, o) ?? {
          status: [400, 401, 402, 403, 404].includes(result.status)
            ? "failed"
            : "unknown",
        }
      );
    },
    async lookup(keys, o, external) {
      if (external) {
        if (!/^re_[a-zA-Z0-9]+$/.test(external)) return;
        const result = await call(keys, "/refunds/" + external);
        return read(result.data, o, external);
      }
      // After a lost POST response recover only by immutable metadata, never by amount alone.
      const response = await call(
        keys,
        "/refunds?charge=" + encodeURIComponent(o.original) + "&limit=100",
      );
      const list = z
        .object({
          object: z.literal("list"),
          data: z.array(z.unknown()).max(100),
        })
        .safeParse(response.data);
      if (!list.success) return;
      const matches = list.data.data.map((x) => read(x, o)).filter(Boolean);
      return matches.length === 1 ? matches[0] : undefined;
    },
  };
}
