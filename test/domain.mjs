import test from "node:test";
import assert from "node:assert/strict";
import * as fc from "fast-check";
import { allocate, money } from "../dist/shared-kernel/money.js";
import { refundShares } from "../dist/modules/refunds/public-api.js";
import { decide } from "../dist/modules/routing/public-api.js";
import { checkOutcome } from "../dist/modules/execution/domain/attempt.js";
import {
  advance,
  checkoutAvailable,
  checkoutLifetimeMs,
} from "../dist/modules/payments/domain/operation.js";
import { Capacity } from "../dist/modules/payments/domain/reservation.js";
import { Notifications } from "../dist/modules/webhooks/public-api.js";

test("minor units and split refunds conserve the original amount per beneficiary", () => {
  for (const amount of [0, -1, 0.5, 1_000_000_000_000, Number.NaN])
    assert.throws(() => money(amount, "EUR"));
  fc.assert(
    fc.property(
      fc.integer({ min: 20, max: 999_999_999_999 }),
      fc.integer({ min: 2, max: 20 }),
      fc.integer({ min: 1, max: 99 }),
      (amount, count, percent) => {
        const part = Math.max(1, Math.floor((amount * percent) / 100));
        const first = refundShares(amount, count, [], part);
        const second = refundShares(amount, count, [first], amount - part);
        assert.equal(
          first.reduce((sum, n) => sum + n, 0),
          part,
        );
        assert.deepEqual(
          first.map((n, i) => n + second[i]),
          allocate(amount, count),
        );
      },
    ),
  );
  assert.throws(() => refundShares(100, 2, [null], 1), /legacy_split_review/);
  assert.throws(
    () => refundShares(100, 2, [[51, 0]], 1),
    /legacy_split_review/,
  );
  assert.throws(() => refundShares(100, 2, [[50, 50]], 1), /split_exhausted/);
});

test("an authorization releases only the remainder and a disputed collection has no actions", () => {
  const auth = {
    state: "authorized",
    kind: "payment",
    amount: 100,
    currency: "EUR",
  };
  const room = new Capacity(auth, 70, false);
  const cancel = { kind: "cancel", currency: "EUR", amount: 30 };
  room.check(cancel);
  assert.throws(
    () => room.check({ ...cancel, amount: 29 }),
    /cancel_remaining_only/,
  );
  assert.throws(() => room.check({ ...cancel, amount: 31 }), /amount_exceeded/);
  assert.throws(
    () => room.check({ ...cancel, currency: "JPY" }),
    /currency_mismatch/,
  );
  assert.deepEqual(
    new Capacity({ ...auth, state: "succeeded" }, 0, true).actions(),
    [],
  );
});

test("a checkout expires exactly at its deadline and changing it creates a new revision", () => {
  const op = Object.freeze({
    state: "requires_action",
    createdAt: new Date(0),
    revision: 0,
  });
  checkoutAvailable(op, checkoutLifetimeMs - 1);
  assert.throws(
    () => checkoutAvailable(op, checkoutLifetimeMs),
    /link_unavailable/,
  );
  const queued = advance(op, "queued");
  assert.equal(queued.revision, 1);
  assert.equal(op.state, "requires_action");
  assert.throws(() => advance(queued, "authorized"), /invalid_transition/);
});

test("ranking works for arbitrary processors, stable ties, binding and unavailable overrides", () => {
  const rule = {
    order: ["B", "A", "C"],
    strategy: "cost",
    fallback: true,
    overrides: [],
  };
  const metric = { cost: 20, latency: 30, success: 9990 };
  const input = { currency: "EUR" };
  const snapshot = {
    bucket: 25,
    preferred: "C",
    providers: rule.order,
    metrics: { A: metric, B: metric, C: { ...metric, cost: 30, latency: 10 } },
  };
  const run = (overrides = {}, enabled = rule.order, target = input) =>
    decide({ ...rule, ...overrides }, target, enabled, snapshot).order;
  assert.deepEqual(run(), ["B", "A", "C"]);
  assert.deepEqual(run({ strategy: "latency", fallback: false }), ["C"]);
  assert.deepEqual(run({ strategy: "weighted" }), ["C", "B", "A"]);
  assert.deepEqual(run({ overrides: [{ currency: "EUR", first: "A" }] }), [
    "A",
    "B",
    "C",
  ]);
  assert.deepEqual(
    run({ overrides: [{ currency: "EUR", first: "A" }] }, ["C"]),
    ["C"],
  );
  assert.deepEqual(run({}, ["C"], { ...input, boundTo: "B" }), []);
  assert.deepEqual(rule.order, ["B", "A", "C"]);
});

test("settlement rejects evidence for another merchant or operation", () => {
  const op = { tenant: "a", id: "1", state: "unknown" };
  const sent = { tenant: "a", operation: "1", status: "sent" };
  checkOutcome(sent, op);
  for (const change of [
    { tenant: "b" },
    { operation: "2" },
    { status: "not_sent" },
    { status: "confirmed" },
  ]) {
    assert.throws(
      () => checkOutcome({ ...sent, ...change }, op),
      /inconsistent_outcome/,
    );
  }
});

test("notification transport runs between commits and stops after six failures", async () => {
  let inTransaction = false;
  const results = [];
  const event = { tries: 0, id: "stable" };
  const outbox = {
    lease: async () => ({ ...event, tries: ++event.tries }),
    finish: async (row, status, delay) => results.push([row.id, status, delay]),
  };
  const run = async (command) => {
    inTransaction = true;
    try {
      return await command({ outbox });
    } finally {
      inTransaction = false;
    }
  };
  const service = new Notifications(
    run,
    async () => {
      assert.equal(inTransaction, false);
      return false;
    },
    () => 0,
  );
  for (let i = 0; i < 6; i++) await service.deliver();
  assert.deepEqual(
    results.map((row) => row[1]),
    [...Array(5).fill("queued"), "dead"],
  );
  assert.deepEqual(results[5], ["stable", "dead", 64]);
});
