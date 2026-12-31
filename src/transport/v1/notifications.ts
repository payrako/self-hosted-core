import { z } from "zod";
import {
  media,
  deliveries,
  observations,
  providers,
  topics,
  failures,
} from "../../modules/notifications/public-api";
import { proof } from "./live";
import { secret } from "./provider-input";
const id = z.uuid(),
  version = z.int().positive(),
  counter = z.int().nonnegative(),
  page = counter.max(100000);
const reference = { id, version };
const email = z.email().max(254),
  phone = z.string().regex(/^\+[1-9]\d{7,14}$/);
const address = z.union([
  z.strictObject({
    medium: z.literal("email"),
    provider: z.enum(["resend", "brevo"]),
    sender: email,
    recipient: email,
    secret: secret.min(8),
  }),
  z.strictObject({
    medium: z.literal("sms"),
    provider: z.literal("twilio"),
    account: z.string().regex(/^AC[a-fA-F0-9]{32}$/),
    keyId: z.string().regex(/^SK[a-fA-F0-9]{32}$/),
    sender: phone,
    recipient: phone,
    secret: secret.min(8),
  }),
  z.strictObject({
    medium: z.literal("sms"),
    provider: z.literal("djosend"),
    sender: z.union([id, z.literal("")]).default(""),
    recipient: phone,
    secret: secret.min(8),
  }),
  z.strictObject({
    medium: z.literal("sms"),
    provider: z.literal("brevo"),
    sender: z.string().regex(/^(?:[a-zA-Z0-9]{1,11}|[0-9]{12,15})$/),
    recipient: phone,
    secret: secret.min(8),
  }),
]);
const rules = {
  priority: z.enum(["critical", "all"]),
  locale: z.enum(["fr", "en"]),
  dailyLimit: version.max(1000),
  topics: z
    .array(z.enum(topics))
    .min(1)
    .max(topics.length)
    .refine((values) => new Set(values).size === values.length),
};
export const NotificationCommand = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("history"),
    filter: z.enum([
      "all",
      "issues",
      "email",
      "sms",
      "delivered",
      "waiting",
      "undelivered",
    ]),
    page,
  }),
  z.strictObject({ action: z.literal("summary") }),
  z.strictObject({
    action: z.literal("enroll"),
    address,
    settings: z.strictObject(rules),
    replace: z.strictObject(reference).optional(),
    consent: z.literal(true),
    ...proof,
  }),
  z.strictObject({
    action: z.literal("track"),
    ...reference,
    trackingVersion: counter,
    hookSecret: secret.min(16),
    ...proof,
  }),
  z.strictObject({
    action: z.literal("untrack"),
    ...reference,
    trackingVersion: counter,
    ...proof,
  }),
  z.strictObject({
    action: z.literal("rules"),
    ...reference,
    settings: z.strictObject(rules),
    ...proof,
  }),
  z.strictObject({
    action: z.literal("verify"),
    ...reference,
    code: z.string().regex(/^\d{6}$/),
    ...proof,
  }),
  z.strictObject({
    action: z.enum(["test", "pause", "resume", "resend", "remove"]),
    ...reference,
    ...proof,
  }),
  z.strictObject({
    action: z.enum(["retry", "dismiss"]),
    id,
    version: counter,
    ...proof,
  }),
]);
const medium = z.enum(media),
  provider = z.enum(providers),
  date = z.string().nullable();
const channel = z.object({
  ...reference,
  medium,
  provider,
  ...rules,
  state: z.enum(["pending", "active", "paused"]),
  sender: z.string(),
  recipient: z.string(),
  expiresAt: date,
  verifiedAt: date,
  attempts: counter,
  used: counter,
  trackingVersion: counter,
  tracking: z.boolean(),
  lastReportAt: date,
  callback: z.string(),
});
const entry = z.object({
  id,
  channelId: id,
  medium,
  provider,
  recipient: z.string().nullable(),
  purpose: z.enum(["case", "verification", "test"]),
  state: z.enum([
    "queued",
    "sending",
    "accepted",
    "failed",
    "uncertain",
    "cancelled",
  ]),
  tries: counter,
  replays: counter,
  acknowledged: z.boolean(),
  retryable: z.boolean(),
  reviewable: z.boolean(),
  acceptedAt: date,
  reportedAt: date,
  delivery: z.enum(deliveries).nullable(),
  timeline: z.array(z.object({ status: z.enum(observations), at: z.string() })),
  failure: z.enum(failures).nullable(),
  createdAt: z.string(),
  dueAt: date,
  caseId: id.nullable(),
  event: z.string().nullable(),
  severity: z.enum(["warning", "critical"]).nullable(),
});
export const NotificationReply = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("ok") }),
  z.object({ kind: z.literal("summary"), issues: counter }),
  z.object({
    kind: z.literal("snapshot"),
    paused: z.boolean(),
    counts: z.object({
      delivered: counter,
      waiting: counter,
      undelivered: counter,
    }),
    channels: z.array(channel),
    jobs: z.array(entry),
    issues: counter,
    more: z.boolean(),
  }),
]);
