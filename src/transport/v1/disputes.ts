import { z } from "zod";
import { proof } from "./live";
const id = z.uuid(),
  revision = z.int().positive(),
  iso = z.iso.datetime(),
  code = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/);
const status = z.enum([
  "inquiry",
  "needs_response",
  "under_review",
  "reversed",
  "accepted",
  "won",
  "lost",
  "closed",
  "review",
]);
const response = z.enum(["none", "unknown", "sent", "failed"]);
const funds = z.enum(["unreported", "withdrawn", "reinstated"]);
const action = z.enum(["accept", "defend"]);
const provider = z.enum(["stripe", "adyen"]);
const event = {
  revision,
  status,
  response,
  funds,
  decision: action.nullable(),
};
export const DisputeView = z.strictObject({
  ...event,
  id,
  environment: z.literal("live"),
  paymentId: id,
  orderId: z.string(),
  provider,
  reason: z.string().nullable(),
  dueAt: iso.nullable(),
  currency: z.enum(["EUR", "USD"]),
  amount: z.int().positive(),
  createdAt: iso,
  updatedAt: iso,
});
export const DisputeDetail = DisputeView.extend({
  history: z.array(
    z.strictObject({
      ...event,
      at: iso,
      source: z.enum([
        "lookup",
        "webhook",
        "accept",
        "defend",
        "sent",
        "failed",
      ]),
    }),
  ),
});
export const DisputePage = z.strictObject({
  data: z.array(DisputeView),
  nextCursor: id.nullable(),
});
export const DefenseOptions = z.strictObject({
  revision,
  accept: z.boolean(),
  text: z.boolean(),
  maxPdfBytes: z.int().positive().max(3145728),
  strategies: z.array(
    z.strictObject({
      code,
      satisfied: z.boolean(),
      documents: z.array(
        z.strictObject({
          code,
          requirement: z.enum([
            "Required",
            "OneOrMore",
            "Optional",
            "AlternativeRequired",
          ]),
          available: z.boolean(),
        }),
      ),
    }),
  ),
});
const file = z.strictObject({
  type: code,
  content: z
    .string()
    .min(12)
    .max(4194304)
    .refine((value) => {
      const bytes = Buffer.from(value, "base64");
      return (
        value === bytes.toString("base64") &&
        ((bytes.subarray(0, 5).toString("latin1") === "%PDF-" &&
          bytes.subarray(-1024).includes("%%EOF")) ||
          (bytes[0] === 255 &&
            bytes[1] === 216 &&
            bytes[2] === 255 &&
            bytes.at(-2) === 255 &&
            bytes.at(-1) === 217))
      );
    }),
});
const base = { revision, consent: z.literal(true) };
export const DecisionInput = z.discriminatedUnion("action", [
  z.strictObject({ ...base, action: z.literal("accept") }),
  z.strictObject({
    ...base,
    action: z.literal("defend"),
    message: z.string().trim().min(1).max(4000).optional(),
    reasonCode: code,
    documents: z
      .array(file)
      .max(6)
      .refine(
        (ds) =>
          ds.reduce((n, d) => n + Buffer.byteLength(d.content, "base64"), 0) <=
          3145728,
      )
      .optional(),
  }),
]);
const filters = {
  status: status.optional(),
  provider: provider.optional(),
  paymentId: id.optional(),
  after: id.optional(),
};
export const DisputeQuery = z.strictObject({
  ...filters,
  limit: z
    .string()
    .regex(/^(?:[1-9]|[1-4][0-9]|50)$/)
    .optional(),
});
export const DisputePanel = DisputePage.extend({
  environment: z.literal("live"),
  available: z.boolean(),
  paused: z.boolean(),
  mfa: z.boolean(),
  version: z.int().nonnegative(),
  enabled: z.boolean(),
  destinationVersion: z.int().nullable(),
  subscribed: z.boolean(),
  open: z.int(),
  urgent: z.int(),
  checking: z.int(),
  unmatched: z.int(),
});
export const DisputeAdmin = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("search"),
    ...filters,
    query: z.string().trim().max(64).optional(),
  }),
  z.strictObject({ action: z.literal("detail"), id }),
  z.strictObject({ action: z.literal("requirements"), id }),
  z.strictObject({
    action: z.literal("respond"),
    id,
    key: id,
    input: DecisionInput,
    ...proof,
  }),
  z.strictObject({
    action: z.literal("settings"),
    version: z.int().nonnegative(),
    enabled: z.boolean(),
    subscribe: z.boolean(),
    destinationVersion: z.int().nullable(),
    consent: z.literal(true),
    ...proof,
  }),
]);
export const DisputeReply = z.union([
  DisputePanel,
  DisputeDetail,
  DefenseOptions,
  z.strictObject({ ok: z.literal(true) }),
]);
