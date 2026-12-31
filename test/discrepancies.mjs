import { test } from "node:test";
import assert from "node:assert/strict";
import {
  observe,
  decide,
  notify,
} from "../dist/modules/discrepancies/domain/case.js";
import {
  inspectOther,
  inspectPayout,
} from "../dist/modules/discrepancies/domain/findings.js";
const policy = {
  graceHours: 72,
  escalationHours: 24,
  alerts: "critical",
  orphans: true,
};
const now = new Date("2026-12-30T00:00:00Z");
const sample = {
  kind: "payout",
  subject: "batch",
  evidence: { issues: ["missing_credit"] },
  fingerprint: "a",
};
const opened = observe(undefined, sample, now, policy, () => "case");
test("discrepancy grace ends at the UTC boundary and preserves independent fee controls", () => {
  const p = {
    id: "sample",
    date: "2026-12-27",
    currency: "EUR",
    declared: 100,
    gross: 100,
    fees: 0,
    net: 100,
    adjustments: 0,
    credit: null,
    ambiguous: false,
  };
  assert.equal(inspectPayout(p, [], new Date(now - 1), policy), undefined);
  assert.deepEqual(inspectPayout(p, [], now, policy).evidence.issues, [
    "missing_credit",
  ]);
  assert.deepEqual(
    inspectPayout({ ...p, sourceChanged: true }, [], new Date(now - 1), policy)
      .evidence.issues,
    ["source_changed"],
  );
  const fact = { condition: "confirmed", date: "2026-12-26" };
  assert.equal(
    inspectOther("payment", fact, now, { ...policy, orphans: false }),
    undefined,
  );
  assert.equal(
    inspectOther("payment", fact, now, policy).evidence.issues[0],
    "unallocated",
  );
});
test("discrepancy escalation takes precedence over snooze, never escalates twice", () => {
  const { ticket } = decide(
    opened.ticket,
    { version: 1, action: "defer", hours: 168 },
    "owner",
    now,
    policy,
  );
  const due = new Date("2026-12-31T00:00:00Z");
  assert.deepEqual(ticket.wakeAt, due);
  const late = observe(ticket, sample, due, policy);
  assert.equal(late.event, "escalated");
  assert.equal(notify(policy, opened), false);
  assert.equal(notify(policy, late), true);
  assert.equal(observe(late.ticket, sample, due, policy), undefined);
  assert.equal(
    notify(
      { ...policy, alerts: "all" },
      { ...late, ticket: { ...late.ticket, kind: "delivery" } },
    ),
    false,
  );
});
test("discrepancy closure and recurrence reuse the case identity and advance alert revision", () => {
  const closed = observe(opened.ticket, undefined, now, policy);
  assert.equal(closed.event, "resolved");
  assert.equal(observe(closed.ticket, undefined, now, policy), undefined);
  const reopened = observe(closed.ticket, sample, now, policy);
  assert.equal(reopened.ticket.id, "case");
  assert.equal(reopened.ticket.alertVersion, 3);
  assert.equal(reopened.event, "reopened");
});
