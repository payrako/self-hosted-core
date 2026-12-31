import { assert } from "../../../shared-kernel/rules";
import type { Issue } from "../../settlements/public-api";

export const kinds = [
  "payout",
  "refund",
  "credit",
  "payment",
  "receipt",
  "source",
  "delivery",
] as const;
export type Kind = (typeof kinds)[number];
export type Finding =
  | Issue
  | "refund_missing"
  | "refund_unresolved"
  | "refund_unsettled"
  | "orphan_credit"
  | "unallocated"
  | "overdue"
  | "receipt_conflict"
  | "unmatched_receipt"
  | "source_failure"
  | "delivery_failed";
export type Evidence = {
  reference: string;
  provider: string | null;
  currency: string | null;
  amount: number | null;
  date: string;
  issues: Finding[];
  variance: number | null;
  feeDelta: number | null;
  reason: string | null;
};
export type Observation = {
  kind: Kind;
  subject: string;
  evidence: Evidence;
  fingerprint: string;
};
export type Policy = {
  version: number;
  graceHours: number;
  escalationHours: number;
  orphans: boolean;
  watchRefunds?: boolean;
  alerts: "off" | "critical" | "all";
  destinationVersion: number | null;
};
export type State = "open" | "deferred" | "accepted" | "resolved";
export type Ticket = Observation & {
  id: string;
  state: State;
  severity: "critical" | "warning";
  assignee: string | null;
  openedAt: Date;
  wakeAt: Date | null;
  escalated: boolean;
  version: number;
  alertVersion: number;
};
export type Command = { id: string; version: number; note: string } & (
  | { action: "claim" | "release" | "accept" | "reopen" | "note" }
  | { action: "defer"; hours: number }
);
export type Event =
  | Command["action"]
  | "opened"
  | "changed"
  | "reopened"
  | "resolved"
  | "reminder"
  | "escalated";
export type Transition = { ticket: Ticket; event: Event };
const hour = 3600000;
const high = new Set<Finding>([
  "refund_duplicate",
  "refund_payment",
  "refund_amount",
  "refund_state",
  "refund_credit",
  "source_changed",
  "math",
  "payout_total",
  "amount",
  "currency",
  "bank_amount",
  "bank_currency",
  "receipt_conflict",
  "source_failure",
  "delivery_failed",
  "fee",
]);
export function elapsed(start: string, now: Date, grace: number) {
  return now.getTime() - Date.parse(start) >= grace * hour;
}
export function deadline(ticket: Pick<Ticket, "openedAt">, policy: Policy) {
  return new Date(ticket.openedAt.getTime() + policy.escalationHours * hour);
}
function transition(t: Ticket, event: Event, alert: boolean): Transition {
  const version = t.version + 1;
  return {
    ticket: { ...t, version, alertVersion: alert ? version : t.alertVersion },
    event,
  };
}
// An accepted exception only applies to the exact evidence the operator saw.
export function observe(
  previous: Ticket | undefined,
  observation: Observation | undefined,
  now: Date,
  policy: Policy,
  newId: () => string,
): Transition | undefined {
  if (!observation) {
    if (!previous || previous.state === "resolved") return;
    return transition(
      { ...previous, state: "resolved", wakeAt: null, assignee: null },
      "resolved",
      false,
    );
  }
  const severity = observation.evidence.issues.some((x) => high.has(x))
    ? "critical"
    : "warning";
  if (!previous || previous.state === "resolved") {
    return transition(
      {
        ...observation,
        id: previous?.id ?? newId(),
        severity,
        state: "open",
        assignee: null,
        openedAt: now,
        wakeAt: null,
        escalated: false,
        version: previous?.version ?? 0,
        alertVersion: 0,
      },
      previous ? "reopened" : "opened",
      true,
    );
  }
  const changed = previous.fingerprint !== observation.fingerprint;
  if (previous.state === "accepted" && !changed) return;
  const reopening = previous.state === "accepted";
  const overdue =
    !reopening && !previous.escalated && now >= deadline(previous, policy);
  const wake = previous.wakeAt && previous.wakeAt <= now;
  if (!changed && !overdue && !wake) return;
  const escalated = !reopening && (previous.escalated || overdue);
  return transition(
    {
      ...previous,
      ...observation,
      state: "open",
      wakeAt: null,
      escalated,
      openedAt: reopening ? now : previous.openedAt,
      assignee: reopening ? null : previous.assignee,
      severity: escalated ? "critical" : severity,
    },
    reopening
      ? "reopened"
      : overdue
        ? "escalated"
        : changed
          ? "changed"
          : "reminder",
    true,
  );
}
export function decide(
  ticket: Ticket,
  command: Command,
  actor: string,
  now: Date,
  policy: Policy,
) {
  assert(
    ticket.version === command.version && ticket.state !== "resolved",
    "stale_version",
  );
  const { action } = command;
  const next = { ...ticket };
  if (action === "reopen") {
    assert(
      ticket.state === "accepted" || ticket.state === "deferred",
      "stale_version",
    );
    if (ticket.state === "deferred")
      assert(!ticket.assignee || ticket.assignee === actor, "case_assigned");
    next.state = "open";
    next.wakeAt = null;
    next.assignee = actor;
    if (ticket.state === "accepted") next.openedAt = now;
  } else {
    assert(ticket.state !== "accepted", "stale_version");
    if (action === "claim") {
      assert(!ticket.assignee, "stale_version");
      next.assignee = actor;
    } else if (action === "release") {
      assert(ticket.assignee, "stale_version");
      next.assignee = null;
    } else if (action !== "note") {
      assert(!ticket.assignee || ticket.assignee === actor, "case_assigned");
      next.assignee = actor;
      if (action === "defer") {
        assert(!ticket.escalated && ticket.state === "open", "stale_version");
        next.state = "deferred";
        next.wakeAt = new Date(
          Math.min(
            now.getTime() + command.hours * hour,
            deadline(ticket, policy).getTime(),
          ),
        );
        assert(next.wakeAt > now, "stale_version");
      } else {
        next.state = "accepted";
        next.wakeAt = null;
      }
    }
  }
  return transition(next, action, action === "reopen" || action === "release");
}
// Use the same event classification for every outbound subscription.
export function announcement(event: Event) {
  switch (event) {
    case "opened":
    case "changed":
    case "reopen":
    case "reopened":
      return "activity";
    case "escalated":
    case "reminder":
      return "followup";
    case "accept":
    case "resolved":
      return "closure";
  }
  return undefined;
}
export function notify(policy: Policy, { event, ticket }: Transition) {
  if (
    policy.alerts === "off" ||
    ticket.kind === "delivery" ||
    !announcement(event)
  )
    return false;
  return policy.alerts === "all" || ticket.severity === "critical";
}
