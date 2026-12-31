import { z } from "zod";
import { destination, secret } from "./provider-input";
const id = z.uuid(),
  version = z.int().nonnegative();
export const proof = {
  password: z.string().min(1).max(128),
  factor: z
    .string()
    .regex(/^(?:\d{6}|[a-f0-9]{16})$/)
    .optional(),
};
export const order = {
  amount: z.int().positive(),
  method: z.string().max(32),
  phone: z.string().min(1).max(18),
  orderId: z
    .string()
    .trim()
    .regex(/^[a-zA-Z0-9][A-Za-z0-9._-]{2,63}$/),
};
export const LiveCommand = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("discover"),
    version,
    apiKey: secret,
    apiKeyId: secret,
  }),
  z.strictObject({
    action: z.literal("configure"),
    ticket: id,
    storeId: id,
    successUrl: destination,
    errorUrl: destination,
    webhookSecret: secret.min(16).optional(),
    ...proof,
  }),
  z.strictObject({ action: z.literal("verify"), version, ...proof }),
  z.strictObject({ action: z.literal("remove"), version, ...proof }),
  z.strictObject({ action: z.literal("prepare"), version, ...order }),
  z.strictObject({
    action: z.literal("confirm"),
    ticket: id,
    consent: z.literal(true),
    ...proof,
  }),
  z.strictObject({ action: z.literal("check"), id, requestId: id.optional() }),
]);
const store = z.object({ id, name: z.string() });
export const LiveReply = z.union([
  z.object({ ok: z.literal(true) }),
  z.object({ ticket: id, stores: z.array(store) }),
  z.object({ ticket: id, store, ...order }),
]);
const text = z.string();
export const LiveSnapshot = z.object({
  environment: z.literal("live"),
  provider: text,
  paused: z.boolean(),
  version,
  maxAmount: z.int(),
  methods: z.array(text),
  phonePattern: text,
  webhookPath: text,
  binding: z
    .object({
      store,
      version,
      webhook: z.boolean(),
      changedAt: text,
      checkedAt: text.nullable(),
      usedAt: text.nullable(),
    })
    .nullable(),
  collections: z.array(
    z.object({
      id,
      version,
      storeId: id,
      orderId: text,
      amount: z.int(),
      method: text,
      reference: text,
      requestId: id.nullable(),
      status: z.enum([
        "unknown",
        "pending",
        "confirmed",
        "declined",
        "rejected",
      ]),
      reason: text.nullable(),
      createdAt: text,
      checkAfter: text.nullable(),
      nextAction: z
        .union([
          z.object({ type: z.literal("ussd"), paymentMethod: text }),
          z.object({
            type: z.literal("redirect"),
            url: text,
            paymentMethod: text,
          }),
        ])
        .optional(),
    }),
  ),
});
