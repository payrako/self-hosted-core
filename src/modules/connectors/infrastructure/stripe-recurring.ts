import { z } from "zod";
import type {
  AccessKeys,
  AttemptIdentity,
  LiveAccount,
  LookupNotice,
  RecurringGateway,
} from "../public-api";
import { stripeSession } from "../application/hosted";
import { pending, type ReadResult, type exchange } from "./live-hosted";
type Call = (
  k: AccessKeys,
  path: string,
  body?: URLSearchParams,
  attempt?: string,
  timeout?: number,
) => ReturnType<typeof exchange>;
export const intentId = /^pi_[A-Za-z0-9]{4,128}$/;
const customer = z.string().regex(/^cus_[a-zA-Z0-9]+$/),
  method = z.string().regex(/^pm_[a-zA-Z0-9]+$/);
export const renewalIntent = z.object({
  object: z.literal("payment_intent"),
  id: z.string().regex(intentId),
  livemode: z.literal(true),
  amount: z.int().positive(),
  currency: z.enum(["usd", "eur"]),
  status: z.string(),
  amount_received: z.int(),
  metadata: z.object({
    payrako_id: z.uuid(),
    payrako_attempt: z.uuid(),
    payrako_account: z.string(),
    payrako_renewal: z.literal("1"),
  }),
});
export const enrollment = z.object({
  object: z.literal("checkout.session"),
  mode: z.literal("payment"),
  livemode: z.literal(true),
  status: z.literal("complete"),
  payment_status: z.literal("paid"),
  id: z.string().regex(stripeSession),
  client_reference_id: z.uuid(),
  amount_total: z.int(),
  currency: z.string(),
  customer,
  metadata: z.object({
    payrako_attempt: z.uuid(),
    payrako_account: z.string(),
  }),
  payment_intent: z.object({
    object: z.literal("payment_intent"),
    id: z.string().regex(intentId),
    status: z.literal("succeeded"),
    livemode: z.literal(true),
    amount_received: z.int(),
    currency: z.string(),
    setup_future_usage: z.literal("off_session"),
    customer,
    payment_method: method,
  }),
});
export function renewalNotice(
  eventId: string,
  data: unknown,
  store: string,
): LookupNotice | undefined {
  const parsed = renewalIntent.safeParse(data);
  if (!parsed.success || parsed.data.metadata.payrako_account !== store) return;
  const r = parsed.data;
  return {
    eventId,
    attempt: r.metadata.payrako_attempt,
    reference: r.metadata.payrako_id,
    amount: r.amount,
    currency: r.currency.toUpperCase(),
    requestId: r.id,
    renewal: true,
  };
}
export function stripeRenewal(
  data: unknown,
  k: LiveAccount,
  p: AttemptIdentity,
  expected?: string,
): ReadResult {
  const parsed = renewalIntent.safeParse(data);
  if (!parsed.success) return;
  const r = parsed.data;
  if (
    (expected && expected !== r.id) ||
    r.metadata.payrako_account !== k.storeId ||
    r.metadata.payrako_attempt !== p.id ||
    r.metadata.payrako_id !== p.operation ||
    r.currency !== p.currency.toLowerCase() ||
    r.amount !== p.amount
  )
    return;
  if (r.status === "succeeded" && r.amount_received === p.amount)
    return { ...p, status: "confirmed", reference: r.id };
  if (
    ["canceled", "requires_payment_method"].includes(r.status) &&
    !r.amount_received
  )
    return { status: "declined", reference: r.id };
  return pending(r.id);
}
export function stripeRecurring(call: Call): RecurringGateway {
  return {
    async mandate(k, p, session) {
      if (!stripeSession.test(session)) return;
      const r = enrollment.safeParse(
        (
          await call(
            k,
            "/checkout/sessions/" + session + "?expand%5B%5D=payment_intent",
          )
        ).data,
      );
      if (!r.success) return;
      const s = r.data,
        i = s.payment_intent;
      if (
        s.id !== session ||
        s.client_reference_id !== p.operation ||
        s.metadata.payrako_account !== k.storeId ||
        s.metadata.payrako_attempt !== p.id ||
        s.customer !== i.customer ||
        s.amount_total !== p.amount ||
        i.amount_received !== p.amount ||
        s.currency !== p.currency.toLowerCase() ||
        s.currency !== i.currency
      )
        return;
      return { customer: s.customer, method: i.payment_method };
    },
    async renew(k, p, token) {
      const r = await call(
        k,
        "/payment_intents",
        new URLSearchParams({
          amount: String(p.amount),
          currency: p.currency.toLowerCase(),
          customer: customer.parse(token.customer),
          payment_method: method.parse(token.method),
          confirm: "true",
          off_session: "true",
          error_on_requires_action: "true",
          "payment_method_types[0]": "card",
          "metadata[payrako_account]": k.storeId,
          "metadata[payrako_id]": p.operation,
          "metadata[payrako_attempt]": p.id,
          "metadata[payrako_renewal]": "1",
        }),
        p.id,
      );
      if ([400, 401, 402, 403, 404].includes(r.status))
        return {
          status: "rejected",
          reason: r.status === 402 ? "declined" : "provider",
        };
      return stripeRenewal(r.data, k, p) ?? { status: "unknown" };
    },
  };
}
