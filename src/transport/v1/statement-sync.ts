import { z } from "zod";
import { proof } from "./live";
const id = z.uuid(),
  text = z.string(),
  nullable = text.nullable(),
  n = z.int(),
  minutes = z.union([
    z.literal(15),
    z.literal(60),
    z.literal(360),
    z.literal(1440),
  ]);
const secret = text
  .min(16)
  .max(1024)
  .regex(/^[!-~]+$/);
const base = {
  label: text
    .trim()
    .min(2)
    .max(54)
    .regex(/^[\p{L}\p{M}\d ._()-]+$/u),
  minutes,
  secret,
};
const since = z.iso.date().regex(/^20/),
  store = text.min(1).max(128),
  next = n.min(1).max(2147483646);
const feed = { ...base, next, endpoint: text.min(12).max(500) };
const setup = z.discriminatedUnion("driver", [
  z.strictObject({
    ...base,
    driver: z.literal("qonto"),
    login: text.regex(/^[a-zA-Z0-9_.-]{1,128}$/),
    account: id,
    since,
  }),
  z.strictObject({ ...base, driver: z.literal("stripe"), store, since }),
  z.strictObject({ ...base, driver: z.literal("adyen"), store, next }),
  z.strictObject({ ...feed, driver: z.literal("bank_feed") }),
  z.strictObject({
    ...feed,
    driver: z.literal("payout_feed"),
    provider: text.min(1).max(48),
    store,
  }),
]);
const target = { id, version: n.positive(), ...proof };
export const SourceCommand = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("history"), page: n.min(0).max(100000) }),
  z.strictObject({
    action: z.literal("create"),
    setup,
    consent: z.literal(true),
    ...proof,
  }),
  z.strictObject({
    action: z.enum(["pause", "resume", "run", "disconnect"]),
    ...target,
  }),
  z.strictObject({ action: z.literal("rotate"), ...target, secret }),
  z.strictObject({ action: z.literal("schedule"), ...target, minutes }),
]);
const source = z.object({
  id,
  label: text,
  driver: z.enum(["qonto", "stripe", "adyen", "bank_feed", "payout_feed"]),
  host: text,
  provider: nullable,
  store: nullable,
  version: n,
  minutes,
  position: n,
  origin: n,
  state: z.enum(["active", "paused", "attention"]),
  lastSuccess: nullable,
  due: nullable,
  error: nullable,
  failures: n,
  busy: z.boolean(),
});
const run = z.object({
  id,
  source: id,
  label: text,
  outcome: z.enum([
    "running",
    "imported",
    "waiting",
    "unchanged",
    "retry",
    "cancelled",
    "expired",
    "attention",
  ]),
  code: nullable,
  started: text,
  finished: nullable,
  added: n,
  ignored: n,
  importId: id.nullable(),
  start: n,
  end: n.nullable(),
});
export const SourceReply = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("snapshot"),
    paused: z.boolean(),
    accounts: z.array(z.object({ provider: text, store })),
    sources: z.array(source),
    runs: z.array(run),
    more: z.boolean(),
  }),
  z.object({ kind: z.literal("ok") }),
]);
