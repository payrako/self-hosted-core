import {
  stripeRecurring,
  renewalNotice,
  intentId,
  stripeRenewal,
} from "./stripe-recurring";
import { stripeDisputes, stripeNotice } from "./stripe-disputes";
import { stripeRefunds } from "./stripe-refunds";
import Stripe from "stripe";
import { z } from "zod";
import type { AccessKeys, LiveConnector } from "../application/live";
import { stripeKey, stripeAccount, stripeSession } from "../application/hosted";
import {
  exchange,
  hosted,
  hostedPayments,
  pending,
  trustedLink,
  type Transport,
} from "./live-hosted";

const session = z.object({
  id: z.string().regex(stripeSession),
  object: z.literal("checkout.session"),
  mode: z.literal("payment"),
  livemode: z.literal(true),
  client_reference_id: z.uuid(),
  amount_total: z.int(),
  currency: z.enum(["eur", "usd"]),
  metadata: z.object({
    payrako_attempt: z.uuid(),
    payrako_account: z.string().regex(stripeAccount),
  }),
  status: z.enum(["open", "complete", "expired"]),
  payment_status: z.enum(["paid", "unpaid"]),
  payment_intent: z
    .union([
      z.string(),
      z.object({
        status: z.string(),
        last_payment_error: z.object({}).nullish(),
      }),
    ])
    .nullish(),
  url: z.string().nullish(),
});
const account = z.object({
  id: z.string().regex(stripeAccount),
  object: z.literal("account"),
  charges_enabled: z.boolean(),
});
export function liveStripe(fetcher: Transport): LiveConnector {
  const sessions = "/checkout/sessions";
  function call(
    keys: AccessKeys,
    path: string,
    body?: URLSearchParams,
    attempt?: string,
    timeoutMs?: number,
  ) {
    if (!stripeKey.test(keys.apiKey)) throw Error("invalid_live_key");
    return exchange(
      fetcher,
      new URL("https://api.stripe.com/v1" + path),
      {
        Authorization: "Bearer " + keys.apiKey,
        "Stripe-Version": Stripe.API_VERSION,
        ...(attempt
          ? {
              "Idempotency-Key": attempt,
              "Content-Type": "application/x-www-form-urlencoded",
            }
          : {}),
      },
      body?.toString(),
      timeoutMs,
    );
  }
  return {
    id: "stripe",
    refunds: stripeRefunds(call),
    disputes: stripeDisputes(call, fetcher),
    recurring: stripeRecurring(call),
    ...hosted,
    async stores(keys, timeoutMs) {
      const response = await call(
        keys,
        "/account",
        undefined,
        undefined,
        timeoutMs,
      );
      const result = account.safeParse(response.data);
      if (!result.success) return response.reason;
      if (!result.data.charges_enabled) return "disabled";
      return [{ id: result.data.id, name: "Stripe" }];
    },
    ...hostedPayments({
      create(keys, p) {
        return call(
          keys,
          sessions,
          new URLSearchParams({
            ...(p.enrollment
              ? {
                  customer_creation: "always",
                  "payment_method_types[0]": "card",
                  "payment_intent_data[setup_future_usage]": "off_session",
                }
              : {}),
            mode: "payment",
            client_reference_id: p.operation,
            success_url: keys.successUrl,
            cancel_url: keys.errorUrl,
            expires_at: String(Math.floor(Date.now() / 1000) + 1860),
            "adaptive_pricing[enabled]": "false",
            "metadata[payrako_attempt]": p.id,
            "metadata[payrako_account]": keys.storeId,
            // Itemized payout exports read PaymentIntent metadata, independently of Checkout.
            "payment_intent_data[metadata][payrako_id]": p.operation,
            "payment_intent_data[metadata][payrako_account]": keys.storeId,
            "line_items[0][quantity]": "1",
            "line_items[0][price_data][unit_amount]": String(p.amount),
            "line_items[0][price_data][currency]": p.currency.toLowerCase(),
            "line_items[0][price_data][product_data][name]": "Payrako",
          }),
          p.id,
        );
      },
      retrieve(keys, id) {
        if (intentId.test(id)) return call(keys, "/payment_intents/" + id);
        if (!stripeSession.test(id)) throw Error("invalid_request");
        return call(keys, sessions + "/" + id + "?expand%5B%5D=payment_intent");
      },
      parse(keys, p, data, expectedId) {
        if (expectedId && intentId.test(expectedId))
          return stripeRenewal(data, keys, p, expectedId);
        const result = session.safeParse(data);
        if (!result.success) return;
        const s = result.data;
        if (
          (expectedId && s.id !== expectedId) ||
          s.client_reference_id !== p.operation ||
          s.metadata.payrako_attempt !== p.id ||
          s.metadata.payrako_account !== keys.storeId ||
          s.amount_total !== p.amount ||
          s.currency !== p.currency.toLowerCase()
        )
          return;
        if (s.status === "complete" && s.payment_status === "paid")
          return { ...p, status: "confirmed", reference: s.id };
        if (s.payment_status !== "unpaid") return;
        // An open session may accept another attempt, even after a failed card.
        const intent = s.payment_intent;
        const failed =
          s.status === "complete" &&
          intent &&
          typeof intent === "object" &&
          (intent.status === "canceled" ||
            (intent.status === "requires_payment_method" &&
              intent.last_payment_error));
        if (s.status === "expired" || failed)
          return { status: "declined", reference: s.id };
        return pending(
          s.id,
          s.status === "open"
            ? trustedLink(s.url, ["checkout.stripe.com"], s.id)
            : undefined,
        );
      },
    }),
    verify(keys, input) {
      const sig = input.headers["stripe-signature"];
      if (typeof sig !== "string" || !keys.webhookSecret) return null;
      try {
        const event = Stripe.webhooks.constructEvent(
          Buffer.from(input.raw),
          sig,
          keys.webhookSecret,
          300,
        );
        if (
          typeof event.id !== "string" ||
          !event.id ||
          event.id.length > 256 ||
          !event.livemode ||
          (event.account && event.account !== keys.storeId)
        )
          return;
        if (event.type.startsWith("payment_intent.")) {
          const notice = renewalNotice(
            event.id,
            event.data.object,
            keys.storeId,
          );
          return notice ? [notice] : undefined;
        }
        if (event.type.startsWith("charge.dispute.")) {
          const proof = stripeNotice(event.id, event.type, event.data.object);
          return proof ? [proof] : undefined;
        }
        if (
          ["refund.created", "refund.updated", "refund.failed"].includes(
            event.type,
          )
        ) {
          const object = z
            .object({
              id: z.string().regex(/^re_[a-zA-Z0-9]+$/),
              charge: z.string(),
              amount: z.int(),
              currency: z.string(),
              metadata: z.object({ payrako_refund: z.uuid() }),
            })
            .safeParse(event.data.object);
          if (!object.success) return;
          const r = object.data;
          return [
            {
              kind: "refund",
              event: "wake",
              external: r.id,
              reference: r.metadata.payrako_refund,
              original: r.charge,
              amount: r.amount,
              currency: r.currency.toUpperCase(),
            },
          ];
        }
        if (
          ![
            "checkout.session.completed",
            "checkout.session.async_payment_succeeded",
            "checkout.session.async_payment_failed",
            "checkout.session.expired",
          ].includes(event.type)
        )
          return;
        const parsed = session.safeParse(event.data.object);
        if (
          !parsed.success ||
          parsed.data.metadata.payrako_account !== keys.storeId
        )
          return;
        const s = parsed.data;
        return [
          {
            eventId: event.id,
            attempt: s.metadata.payrako_attempt,
            reference: s.client_reference_id,
            amount: s.amount_total,
            currency: s.currency.toUpperCase(),
            requestId: s.id,
          },
        ];
      } catch {
        return null;
      }
    },
  };
}
