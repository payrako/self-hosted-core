import { z } from "zod";
import { proof } from "./live";
import { destination } from "./provider-input";
const id = z.uuid(),
  version = z.int().nonnegative(),
  text = z.string(),
  nullable = text.nullable(),
  flag = z.boolean();
export const MonitorCommand = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("history"),
    section: z.enum(["payments", "receipts", "checks", "deliveries"]),
    page: z.int().min(0).max(100000),
    open: flag,
    queued: flag.optional(),
    orderId: text.trim().min(1).max(64).optional(),
    provider: text.regex(/^[a-z0-9_-]{1,40}$/).optional(),
  }),
  z.strictObject({
    action: z.literal("destination"),
    version,
    url: destination,
    ...proof,
  }),
  z.strictObject({ action: z.literal("disconnect"), version, ...proof }),
  z.strictObject({ action: z.literal("test"), version }),
  z.strictObject({ action: z.literal("review"), id }),
  z.strictObject({ action: z.literal("replay"), version, id, ...proof }),
]);
const entry = { id, createdAt: text, orderId: text, provider: text };
export const MonitorSnapshot = z.object({
  paused: flag,
  more: flag,
  summary: z.object({
    pending: version,
    issues: version,
    dead: version,
    queued: version,
  }),
  bindings: z.array(
    z.object({ provider: text, connected: flag, webhook: flag, path: text }),
  ),
  destination: z.object({ version, host: nullable, verifiedAt: nullable }),
  payments: z.array(
    z.object({
      ...entry,
      amount: z.int(),
      currency: text,
      status: z.enum([
        "pending",
        "confirmed",
        "unknown",
        "declined",
        "rejected",
      ]),
      state: z.enum([
        "closed",
        "checking",
        "disconnected",
        "missing",
        "expired",
        "attention",
        "waiting",
      ]),
      reason: nullable,
      checkAfter: nullable,
      failures: version,
      hasReference: flag,
      notifiedAt: nullable,
    }),
  ),
  receipts: z.array(
    z.object({
      ...entry,
      orderId: nullable,
      outcome: z.enum([
        "confirmed",
        "unchanged",
        "unmatched",
        "missing",
        "conflict",
        "scheduled",
      ]),
      discrepancy: z
        .enum([
          "amount",
          "currency",
          "store",
          "attempt",
          "reference",
          "method",
          "terminal",
          "event",
        ])
        .nullable(),
      reportedAmount: z.int(),
      reportedCurrency: nullable,
      expectedAmount: z.int().nullable(),
      expectedCurrency: nullable,
      duplicates: version,
      lastSeen: text,
      reviewedAt: nullable,
    }),
  ),
  checks: z.array(
    z.object({
      ...entry,
      source: z.enum(["poll", "webhook", "manual"]),
      outcome: text,
      reason: nullable,
    }),
  ),
  deliveries: z.array(
    z.object({
      ...entry,
      provider: nullable,
      orderId: nullable,
      event: text,
      state: z.enum(["queued", "sending", "dead", "delivered", "cancelled"]),
      tries: version,
      replays: version,
      version,
      responseCode: z.int().nullable(),
      dueAt: nullable,
      reason: nullable,
    }),
  ),
});
export const MonitorReply = z.union([
  z.object({ ok: z.literal(true) }),
  z.object({ secret: text }),
  MonitorSnapshot,
]);
