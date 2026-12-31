import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ConnectorRegistry } from "../dist/modules/connectors/public-api.js";
import { builtins } from "../dist/psp/builtins.js";
import { loadRegistry } from "../dist/psp/index.js";
import {
  gateway,
  lookupFor,
  verifierFor,
} from "../dist/modules/connectors/infrastructure/gateway.js";
import { checkRule, decide } from "../dist/modules/routing/public-api.js";

const descriptor = {
  id: "test-pay",
  operations: ["payment", "refund"],
  currencies: ["EUR"],
  metrics: { cost: 10, success: 9900, latency: 90 },
};
const identity = {
  tenant: "demo",
  provider: descriptor.id,
  id: randomUUID(),
  operation: randomUUID(),
  currency: "EUR",
  amount: 100,
};
const request = {
  kind: "payment",
  capture: "auto",
  amount: 100,
  currency: "EUR",
};
const dispatch = { ...identity, request };
const sandbox = {
  ...descriptor,
  mode: "sandbox",
  timeoutMs: 500,
  async send() {
    return { status: "confirmed", reference: "pay-1" };
  },
  async lookup() {
    return undefined;
  },
};
const registry = (patch) => new ConnectorRegistry([{ ...sandbox, ...patch }]);

test("only reviewed, distinct sandbox entries can be activated", () => {
  assert.deepEqual(loadRegistry("").providers, ["atlas", "boreal"]);
  assert.deepEqual(loadRegistry(" cobalt ").providers, [
    "atlas",
    "boreal",
    "cobalt",
  ]);
  assert.throws(() => loadRegistry("cobalt,cobalt"), /duplicate_connector/);
  assert.throws(() => loadRegistry("unknown"), /unknown_connector/);
  assert.throws(() => loadRegistry("../cobalt"), /invalid_connector_id/);
  assert.throws(
    () => new ConnectorRegistry([...builtins, builtins[0]]),
    /duplicate_connector/,
  );
  for (const id of [
    "__proto__",
    "stripe",
    "adyen",
    "constructor",
    "a",
    ".",
    "A-pay",
    "a/b",
    "a".repeat(33),
  ])
    assert.throws(() => registry({ id }), /invalid_connector_id/);
  for (const patch of [
    { operations: [] },
    { operations: ["pay"] },
    { currencies: ["EUR", "EUR"] },
    { currencies: ["XYZ"] },
    { metrics: { ...descriptor.metrics, success: 10001 } },
    { mode: "production" },
    { send: undefined },
    { lookup: null },
    { timeoutMs: 0 },
    { timeoutMs: 30001 },
    { verifyWebhook: true },
  ])
    assert.throws(() => registry(patch), /invalid_connector/);
});
test("catalog snapshots are immutable, redact the adapter and check the full manual capture lifecycle", () => {
  const caps = structuredClone(descriptor);
  const catalog = registry({ ...caps, secret: "do-not-expose" });
  caps.currencies.push("JPY");
  caps.metrics.cost = 0;
  assert.equal(catalog.metrics[descriptor.id].cost, 10);
  assert.equal(
    catalog.supports(descriptor.id, { ...request, currency: "JPY" }),
    false,
  );
  assert.equal(
    catalog.supports(descriptor.id, { ...request, capture: "manual" }),
    false,
  );
  assert.equal(
    registry({ operations: ["payment", "capture", "cancel"] }).supports(
      descriptor.id,
      { ...request, capture: "manual" },
    ),
    true,
  );
  assert.equal(catalog.supports("stripe", request), false);
  assert.equal(catalog.matrix[descriptor.id].payment, "sandbox");
  assert.equal(catalog.matrix[descriptor.id].capture, "unavailable");
  assert.throws(() => {
    catalog.matrix[descriptor.id].payment = "unavailable";
  }, TypeError);
  assert.throws(() => catalog.providers.push("evil"), TypeError);
  assert.doesNotMatch(JSON.stringify(catalog.matrix), /secret|do-not-expose/);
});
test("weights cover a whole route and redistribute across eligible processors", () => {
  const { providers, metrics } = loadRegistry("cobalt");
  const rule = {
    strategy: "weighted",
    order: providers,
    weights: { atlas: 20, boreal: 30, cobalt: 50 },
    overrides: [],
    fallback: true,
  };
  checkRule(rule);
  for (const weights of [
    { atlas: 100 },
    { atlas: 0, boreal: 50, cobalt: 50 },
    { atlas: 20, boreal: 20, cobalt: 59 },
    { atlas: 20, boreal: 30, unknown: 50 },
  ]) {
    assert.throws(() => checkRule({ ...rule, weights }), /invalid_weights/);
  }
  const choices = (enabled, unsupported = []) => {
    const counts = {};
    for (let bucket = 0; bucket < 100; bucket++) {
      const id = decide(rule, request, enabled, {
        bucket,
        providers,
        metrics,
        unsupported,
      }).order[0];
      counts[id] = (counts[id] ?? 0) + 1;
    }
    return counts;
  };
  assert.deepEqual(choices(providers), rule.weights);
  assert.deepEqual(choices(providers, ["cobalt"]), { atlas: 40, boreal: 60 });
  assert.deepEqual(choices(["cobalt"]), { cobalt: 100 });
});
test("exceptions, invalid payloads and deadline expiry are inconclusive, never declines", async () => {
  for (const send of [
    async () => {
      throw Error("private");
    },
    async () => ({ status: "confirmed", reference: "bad\nvalue" }),
    async () => ({ status: "declined", raw: "private" }),
    async () => null,
  ]) {
    assert.deepEqual(await gateway(registry({ send })).send(dispatch), {
      status: "unknown",
    });
  }
  let aborted = 0;
  const delayed = (_, signal) =>
    new Promise((resolve) =>
      signal.addEventListener("abort", () => {
        aborted++;
        resolve({ status: "confirmed", reference: "late" });
      }),
    );
  const cat = registry({ timeoutMs: 5, send: delayed, lookup: delayed });
  assert.deepEqual(await gateway(cat).send(dispatch), { status: "unknown" });
  assert.equal(await lookupFor(cat)(identity), undefined);
  assert.equal(aborted, 2);
  let calls = 0;
  const p = gateway(
    registry({
      send: async (input) => {
        calls++;
        input.request.currency = "JPY";
        return { status: "declined" };
      },
    }),
  );
  assert.deepEqual(
    await p.send({ ...dispatch, request: { ...request, kind: "capture" } }),
    { status: "unknown" },
  );
  assert.equal(calls, 0);
  assert.deepEqual(await p.send(dispatch), { status: "declined" });
  assert.equal(request.currency, "EUR");
});
test("verification requires a scoped, well-formed terminal event and a verifier", async () => {
  const { provider, tenant } = identity;
  const input = { tenant, provider, raw: new Uint8Array(), headers: {} };
  const event = {
    operation: identity.operation,
    amount: identity.amount,
    currency: identity.currency,
    tenant,
    provider,
    attempt: identity.id,
    eventId: randomUUID(),
    outcome: "succeeded",
    reference: "pay-1",
  };
  await assert.rejects(verifierFor(registry({}))(input), /not_found/);
  for (const patch of [
    { tenant: "second" },
    { provider: "atlas" },
    { reference: "" },
    { eventId: "bad" },
    { extra: "private" },
  ]) {
    await assert.rejects(
      verifierFor(
        registry({ verifyWebhook: async () => ({ ...event, ...patch }) }),
      )(input),
      /invalid_signature/,
    );
  }
  assert.deepEqual(
    await verifierFor(registry({ verifyWebhook: async () => event }))(input),
    event,
  );
});
