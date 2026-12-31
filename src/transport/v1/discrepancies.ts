import { z } from "zod";
import { kinds } from "../../modules/discrepancies/public-api";
import { proof } from "./live";
import { settlementIssue } from "./settlements";
const id = z.uuid(),
  text = z.string(),
  n = z.int(),
  version = n.positive(),
  nullable = text.nullable(),
  flag = z.boolean(),
  page = n.min(0).max(100000),
  kind = z.enum(kinds);
const policy = {
  version: n.nonnegative(),
  graceHours: n.min(0).max(720),
  escalationHours: n.min(1).max(720),
  orphans: flag,
  watchRefunds: flag.optional(),
  alerts: z.enum(["off", "critical", "all"]),
  destinationVersion: version.nullable(),
};
const edit = {
  id,
  version,
  note: text
    .trim()
    .min(5)
    .max(280)
    .regex(/^[^\p{Cc}\p{Cf}]+$/u),
  ...proof,
};
export const CaseCommand = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("summary") }),
  z.strictObject({
    action: z.literal("history"),
    filter: z.enum([
      "active",
      "unread",
      "critical",
      "deferred",
      "accepted",
      "resolved",
      "mine",
      "failed",
      "all",
    ]),
    page,
    kind: kind.optional(),
    search: text.trim().min(1).max(128).optional(),
  }),
  z.strictObject({ action: z.literal("detail"), id, page }),
  z.strictObject({ action: z.literal("seen"), id, version }),
  z.strictObject({ action: z.literal("scan") }),
  z.strictObject({
    action: z.literal("retry"),
    id,
    version: n.nonnegative(),
    ...proof,
  }),
  z.strictObject({ action: z.literal("configure"), ...policy, ...proof }),
  z.strictObject({
    action: z.enum(["claim", "release", "accept", "reopen", "note"]),
    ...edit,
  }),
  z.strictObject({
    action: z.literal("defer"),
    ...edit,
    hours: n.min(1).max(168),
  }),
]);
const issues = z.array(
  z.union([
    settlementIssue,
    z.enum([
      "refund_missing",
      "refund_unresolved",
      "refund_unsettled",
      "orphan_credit",
      "unallocated",
      "overdue",
      "receipt_conflict",
      "unmatched_receipt",
      "source_failure",
      "delivery_failed",
    ]),
  ]),
);
const severity = z.enum(["warning", "critical"]),
  state = z.enum(["open", "deferred", "accepted", "resolved"]);
const evidence = z.object({
  reference: text,
  provider: nullable,
  date: text,
  currency: nullable,
  amount: n.nullable(),
  variance: n.nullable(),
  feeDelta: n.nullable(),
  reason: nullable,
  issues,
});
const item = z.object({
  id,
  version,
  kind,
  subject: id,
  state,
  severity,
  assignee: id.nullable(),
  owner: nullable,
  openedAt: text,
  changedAt: text,
  wakeAt: nullable,
  escalated: flag,
  unread: flag,
  failed: flag,
  evidence,
});
const event = z.object({
  id,
  version,
  action: z.enum([
    "opened",
    "changed",
    "resolved",
    "reopened",
    "escalated",
    "reminder",
    "accept",
    "reopen",
    "defer",
    "claim",
    "release",
    "note",
  ]),
  actor: nullable,
  note: nullable,
  severity,
  state,
  issues,
  created: text,
  delivery: z
    .enum(["queued", "sending", "delivered", "dead", "cancelled"])
    .nullable(),
  tries: n,
  replays: n,
  responseCode: n.nullable(),
  failure: nullable,
});
const summary = {
  paused: flag,
  policy: z.object(policy),
  destination: z.object({ version, host: text }).nullable(),
  counts: z.object({
    active: n,
    critical: n,
    deferred: n,
    unread: n,
    failed: n,
  }),
  scanError: flag,
  lastScan: nullable,
};
export const CaseReply = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("summary"), ...summary }),
  z.object({
    kind: z.literal("snapshot"),
    ...summary,
    cases: z.array(item),
    more: flag,
  }),
  z.object({
    kind: z.literal("detail"),
    item,
    deadline: nullable,
    events: z.array(event),
    more: flag,
  }),
  z.object({ kind: z.literal("ok") }),
]);
