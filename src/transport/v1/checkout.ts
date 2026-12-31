import { z } from "zod";
import { order, proof } from "./live";
import { MerchantPayment } from "./merchant";

const method = z.enum(["wave", "orange", "djamo", "mtn", "moov", "hosted"]);
const profile = z.strictObject({
  enabled: z.boolean(),
  name: z
    .string()
    .trim()
    .min(1)
    .max(48)
    .regex(/^[\p{L}\p{M}\p{N} '&.()_-]+$/u),
  accent: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  theme: z.enum(["light", "dark"]),
  locale: z.enum(["fr", "en"]),
  // 96 x 96 RGBA pixels. No executable markup, external URL or image decoder.
  logo: z
    .string()
    .length(49152)
    .regex(/^[a-zA-Z0-9+/]+$/)
    .nullable(),
  methods: z.array(method).min(1).max(6),
  minutes: z.int().min(5).max(30),
});
const id = z.uuid();
export const CheckoutInput = z.strictObject({
  reference: order.orderId,
  amount: z.int().min(1).max(10000000),
  currency: z.enum(["XOF", "EUR", "USD"]),
});
const session = CheckoutInput.extend({
  id,
  environment: z.literal("live"),
  version: z.int(),
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  status: z.enum(["open", "submitted", "cancelled", "expired"]),
  paymentId: id.nullable(),
  paymentStatus: MerchantPayment.shape.status.nullable(),
});
export const CheckoutSession = session;
export const CheckoutLink = session.extend({
  url: z.url({ protocol: /^https$/ }).nullable(),
});
export const CheckoutPage = z.strictObject({
  data: z.array(session),
  nextCursor: id.nullable(),
});
export const CheckoutCommand = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("publish"),
    version: z.int().min(0),
    profile,
    consent: z.literal(true),
    ...proof,
  }),
  z.strictObject({
    action: z.literal("cancel"),
    id,
    consent: z.literal(true),
    ...proof,
  }),
]);
export const CheckoutSettings = z.strictObject({
  version: z.int(),
  profile,
  available: z.boolean(),
  paused: z.boolean(),
  mfa: z.boolean(),
  returnUrl: z.string().nullable(),
  recent: z.array(session),
});
export const CheckoutConsent = z.union([
  z.strictObject({
    paymentMethod: z.literal("hosted"),
    consent: z.literal(true),
  }),
  z.strictObject({
    paymentMethod: method.exclude(["hosted"]),
    phone: z.string().regex(/^\+?225\d{10}$/),
    consent: z.literal(true),
  }),
]);
export const PayerView = z.strictObject({
  environment: z.literal("live"),
  reference: order.orderId,
  amount: z.int(),
  currency: CheckoutInput.shape.currency,
  brand: profile.omit({ enabled: true, minutes: true }),
  expiresAt: z.iso.datetime(),
  returnUrl: z.string().nullable(),
  status: z.enum(["open", ...MerchantPayment.shape.status.options]),
  paymentMethod: z.string().nullable(),
  nextAction: MerchantPayment.shape.nextAction,
});
