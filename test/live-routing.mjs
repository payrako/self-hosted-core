import test from "node:test";
import assert from "node:assert/strict";
import { route, health } from "../dist/modules/routing/public-api.js";

const base = {
  version: 1,
  storeId: "test",
  minAmount: 50,
  maxAmount: 1000,
  currencies: ["EUR", "USD"],
  cooldownUntil: null,
  samples: 5,
  successes: 4,
  latencyMs: 100,
};
const rails = [
  { ...base, provider: "first" },
  { ...base, provider: "second", successes: 5, latencyMs: 200 },
];
const order = { amount: 100, currency: "EUR" };
const policy = {
  strategy: "adaptive",
  enabled: true,
  fallback: true,
  order: ["first", "second"],
  overrides: [],
};

test("adaptive ordering prioritizes reliability, then latency with a minimum sample size", () => {
  const rank = (list, p = policy) =>
    route(p, list, order, 0).candidates.map((c) => c.provider);
  assert.deepEqual(rank(rails), ["second", "first"]);
  assert.equal(
    rank([{ ...rails[0], samples: 2, successes: 1 }, rails[1]])[0],
    "first",
  );
  assert.equal(rank([{ ...rails[0], successes: 5 }, rails[1]])[0], "first");
  assert.equal(
    rank(rails, {
      ...policy,
      overrides: [{ currency: "EUR", first: "first" }],
    })[0],
    "first",
  );
  assert.deepEqual(rank(rails, { ...policy, fallback: false }), ["second"]);
  assert.deepEqual(
    rank([
      { ...rails[0], storeId: null },
      { ...rails[1], currencies: ["USD"] },
    ]),
    [],
  );
  const weighted = {
    ...policy,
    strategy: "weighted",
    weights: { first: 23, second: 77 },
  };
  assert.equal(
    Array.from(
      { length: 100 },
      (_, i) => route(weighted, rails, order, i).candidates[0].provider,
    ).filter((p) => p === "first").length,
    23,
  );
});
test("health needs two consecutive recent failures and recovers without a scheduled job", () => {
  const at = new Date(),
    good = { code: "ready", latencyMs: 71, at, uncertain: false },
    bad = { ...good, uncertain: true };
  assert.equal(health([bad, good, bad], at).cooldownUntil, null);
  assert.equal(
    health([bad, bad], at).cooldownUntil,
    new Date(+at + 60000).toISOString(),
  );
  assert.equal(health([bad, bad], new Date(+at + 60000)).cooldownUntil, null);
  assert.equal(
    health([bad, { ...bad, at: new Date(+at - 60001) }], at).cooldownUntil,
    null,
  );
});
