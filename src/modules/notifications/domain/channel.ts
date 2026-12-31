import { assert } from "../../../shared-kernel/rules";
export const media = ["email", "sms"] as const;
export const topics = ["activity", "followup", "closure"] as const;
export const providers = ["resend", "brevo", "twilio", "djosend"] as const;
export const failures = [
  "credentials",
  "rejected",
  "throttled",
  "unavailable",
  "unknown",
  "expired",
  "limit",
  "provider",
] as const;
export type Medium = (typeof media)[number];
export type Provider = (typeof providers)[number];
export type Failure = (typeof failures)[number];
export type Topic = (typeof topics)[number];
export type Purpose = "verification" | "test" | "case";
export type Rules = {
  priority: "critical" | "all";
  topics: Topic[];
  locale: "fr" | "en";
  dailyLimit: number;
};
export type Address = {
  medium: Medium;
  provider: Provider;
  recipient: string;
  sender: string;
  secret: string;
  account?: string;
  keyId?: string;
};
export type Version = { id: string; version: number };
export type Channel = Version &
  Rules & {
    medium: Medium;
    provider: Provider;
    state: "pending" | "active" | "paused";
    attempts: number;
    expiresAt: Date | null;
    trackingVersion: number;
    tracking: boolean;
  };
export type Mutation =
  | { action: "enroll"; address: Address; settings: Rules; replace?: Version }
  | ({ action: "track"; trackingVersion: number; hookSecret: string } & Version)
  | ({ action: "untrack"; trackingVersion: number } & Version)
  | ({ action: "rules"; settings: Rules } & Version)
  | ({ action: "verify"; code: string } & Version)
  | ({
      action:
        "pause" | "resume" | "remove" | "test" | "resend" | "retry" | "dismiss";
    } & Version);
export type Query =
  | { action: "summary" }
  | {
      action: "history";
      page: number;
      filter:
        | "all"
        | "issues"
        | "email"
        | "sms"
        | "delivered"
        | "waiting"
        | "undelivered";
    };
export type Notice = {
  eventId: string;
  topic: Topic;
  severity: "warning" | "critical";
};
export function mask(value: string) {
  const parts = value.split("@");
  return parts.length === 2
    ? parts[0].slice(0, 1) + "•••@" + parts[1]
    : "•••" + value.slice(-Math.min(4, Math.floor(value.length / 2)));
}
export function checkChannel(
  c: Channel,
  cmd: Exclude<Mutation, { action: "enroll" }>,
  now: Date,
) {
  assert(c.version === cmd.version, "stale_version");
  switch (cmd.action) {
    case "track":
    case "untrack":
      assert(
        c.state !== "pending" &&
          c.trackingVersion === cmd.trackingVersion &&
          (cmd.action === "track" || c.tracking),
        "stale_version",
      );
      break;
    case "verify":
      assert(
        c.state === "pending" &&
          c.expiresAt &&
          c.expiresAt > now &&
          c.attempts < 5,
        "notice_expired",
      );
      break;
    case "resend":
      assert(c.state === "pending", "stale_version");
      break;
    case "test":
    case "pause":
      assert(c.state === "active", "stale_version");
      break;
    case "resume":
      assert(c.state === "paused", "stale_version");
      break;
    case "rules":
      assert(c.state !== "pending", "stale_version");
      break;
  }
}

export type Outcome =
  | { kind: "accepted"; reference: string }
  | "credentials"
  | "rejected"
  | { kind: "throttled"; retryAfter: number }
  | "provider"
  | "unknown";
export type Resolution = {
  state: "queued" | "failed" | "uncertain" | "accepted";
  failure: Failure | null;
  delay?: number;
  reference?: string;
};
export function resolveAttempt(
  outcome: Outcome,
  safeRetry: boolean,
  tries: number,
): Resolution {
  if (typeof outcome === "object" && outcome.kind === "accepted")
    return { state: "accepted", failure: null, reference: outcome.reference };
  const uncertain = outcome === "unknown" || outcome === "provider";
  const failure = typeof outcome === "object" ? outcome.kind : outcome;
  if (tries < 5 && (failure === "throttled" || (uncertain && safeRetry)))
    return {
      state: "queued",
      failure,
      delay: Math.max(
        [30, 120, 480, 1800][tries - 1],
        typeof outcome === "object" ? outcome.retryAfter : 0,
      ),
    };
  return { state: uncertain ? "uncertain" : "failed", failure };
}
