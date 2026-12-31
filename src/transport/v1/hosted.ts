import { z } from "zod";
import {
  stripeSession,
  stripeAccount,
  stripeKey,
  adyenLink,
  adyenMerchant,
  adyenPrefix,
  adyenKey,
} from "../../modules/connectors/public-api";
import { destination, secret } from "./provider-input";
import { LiveCommand, LiveReply, LiveSnapshot, proof, order } from "./live";

const version = z.int().nonnegative(),
  id = z.uuid();
const currency = z.enum(["EUR", "USD"]);
const hostedOrder = {
  amount: z.int().min(50),
  currency,
  orderId: order.orderId,
  method: z.literal("hosted"),
};
const store = z.object({ id: z.string(), name: z.string() });
const reply = z.union([
  z.object({ ok: z.literal(true) }),
  z.object({ ticket: id, stores: z.array(store) }),
  z.object({ ticket: id, store, ...hostedOrder }),
]);
const snapshot = LiveSnapshot.omit({ phonePattern: true }).extend({
  provider: z.enum(["stripe", "adyen"]),
  currencies: z.array(currency),
  minAmount: z.int(),
  binding: LiveSnapshot.shape.binding.unwrap().extend({ store }).nullable(),
  collections: z.array(
    LiveSnapshot.shape.collections.element.extend({
      storeId: z.string(),
      currency,
      requestId: z.string().nullable(),
    }),
  ),
});
const discover = { action: z.literal("discover"), version };
const configure = {
  action: z.literal("configure"),
  ticket: id,
  successUrl: destination,
  ...proof,
};
function common(request: RegExp) {
  return [
    z.strictObject({ action: z.literal("verify"), version, ...proof }),
    z.strictObject({ action: z.literal("remove"), version, ...proof }),
    z.strictObject({ action: z.literal("prepare"), version, ...hostedOrder }),
    z.strictObject({
      action: z.literal("confirm"),
      ticket: id,
      consent: z.literal(true),
      ...proof,
    }),
    z.strictObject({
      action: z.literal("check"),
      id,
      requestId: z.string().regex(request).optional(),
    }),
  ] as const;
}
export const stripeProtocol = {
  snapshot,
  reply,
  command: z.discriminatedUnion("action", [
    z.strictObject({ ...discover, apiKey: secret.regex(stripeKey) }),
    z.strictObject({
      ...configure,
      storeId: z.string().regex(stripeAccount),
      errorUrl: destination,
      webhookSecret: secret.regex(/^whsec_[a-zA-Z0-9]{16,240}$/).optional(),
    }),
    ...common(stripeSession),
  ]),
};
export const adyenProtocol = {
  snapshot,
  reply,
  command: z.discriminatedUnion("action", [
    z.strictObject({
      ...discover,
      apiKey: secret.regex(adyenKey),
      merchantAccount: z.string().trim().regex(adyenMerchant),
      livePrefix: z.string().trim().regex(adyenPrefix),
    }),
    z.strictObject({
      ...configure,
      storeId: z.string().regex(adyenMerchant),
      webhookSecret: secret.regex(/^[a-fA-F0-9]{64}$/).optional(),
    }),
    ...common(adyenLink),
  ]),
};

export function protocol(provider: string) {
  switch (provider) {
    case "stripe":
      return stripeProtocol;
    case "adyen":
      return adyenProtocol;
    case "jeko":
      return { snapshot: LiveSnapshot, reply: LiveReply, command: LiveCommand };
    default:
      throw Error("unknown_connector");
  }
}
