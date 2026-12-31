import test, { before, after, mock } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pool, migrate } from "../dist/platform/postgres.js";
import { signed, verify } from "../dist/modules/identity/public-api.js";
import { installed } from "../dist/psp/installed.js";
import { compareReport } from "../dist/modules/reconciliation/infrastructure/postgres.js";

// This test process adds a fixture at the factory boundary. It is never in the shipped manifest.
const sent = [];
let probe, duringSend;
const fixture = () => ({
  id: "fixture",
  mode: "sandbox",
  currencies: ["EUR"],
  operations: ["payment", "refund"],
  metrics: { cost: 19, success: 9990, latency: 168 },
  timeoutMs: 2000,
  async send(input) {
    sent.push(input);
    if (duringSend) return duringSend(input);
    if (input.request.kind === "refund")
      return { status: "confirmed", reference: "refund-1" };
    return { status: "unknown" };
  },
  async lookup(identity) {
    return probe?.(identity);
  },
  async verifyWebhook({ raw, headers, tenant, provider }) {
    const body = Buffer.from(raw).toString("utf8");
    verify(tenant, body, headers["fixture-signature"] ?? "");
    return { ...JSON.parse(body), provider, tenant };
  },
});
assert.equal(process.env.PAYRAKO_ENV, "sandbox");
process.env.PAYRAKO_SANDBOX_CONNECTORS = "cobalt,fixture";
const loader = mock.method(installed, "get", (id) =>
  id === "fixture" ? fixture : Map.prototype.get.call(installed, id),
);
const { start } = await import("../dist/main.js");
const { services } = await import("../dist/bootstrap/wiring.js");
const { catalog } = await import("../dist/psp/index.js");
loader.mock.restore();
const jobs = services();
const schema = "extensions_" + randomUUID().replaceAll("-", "");
let app, base;
before(async () => {
  pool.options.options = "-c search_path=" + schema;
  await pool.query("CREATE SCHEMA " + schema);
  await migrate();
  app = await start(0);
  base = await app.getUrl();
});
after(async () => {
  await app?.close();
  await pool.query("DROP SCHEMA " + schema + " CASCADE");
  await pool.end();
});
async function call(path, body, headers = {}, expected = body ? 201 : 200) {
  const res = await fetch(base + path, {
    method: body ? "POST" : "GET",
    headers: {
      authorization: "Bearer " + process.env.API_KEY,
      "content-type": "application/json",
      "idempotency-key": randomUUID(),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const result = await res.json();
  assert.equal(
    res.status,
    expected,
    path + " " + res.status + " " + result.code,
  );
  return result;
}
const payment = { kind: "payment", currency: "EUR", amount: 201 };
const activate = (provider, enabled = true) =>
  call("/v1/accounts", { provider, enabled });
const rule = (...order) => ({
  schema: 1,
  strategy: "priority",
  fallback: true,
  order,
});
const publish = async (policy) =>
  call("/v1/rules", { expected: (await call("/v1/rules")).version, policy });
const detail = (id) => call("/v1/operations/" + id);
const create = (body) => call("/v1/operations", body);
const send = async (body) => {
  const { id } = await create(body);
  await jobs.execution.processNext();
  return detail(id);
};
test("a third simulator is opt-in per merchant, with preview, execution, reconciliation, analytics and refund pinning", async () => {
  const cap = await call("/v1/capabilities");
  assert.equal(cap.cobalt.payment, "simulated");
  assert.equal(cap.cobalt.refund, "simulated");
  assert.equal(cap.cobalt.payout, "unavailable");
  assert.equal(cap.fixture.payment, "sandbox");
  await call("/v1/accounts", { provider: "stripe", enabled: true }, {}, 400);
  const policy = rule("cobalt", "atlas", "boreal");
  const key = randomUUID();
  const preview = (request = payment) =>
    call("/v1/simulate", { key, request, policy });
  assert.deepEqual((await preview()).order, ["atlas", "boreal"]);
  await activate("cobalt");
  assert.equal(
    (
      await call("/v1/accounts", undefined, {
        authorization: "Bearer " + process.env.SECOND_KEY,
      })
    ).enabled.includes("cobalt"),
    false,
  );
  assert.deepEqual((await call("/v1/rules")).policy.order, ["atlas", "boreal"]);
  await publish(policy);
  for (const patch of [
    { currency: "JPY" },
    { capture: "manual" },
    { kind: "payout", to: "sim_a" },
  ]) {
    const decision = await preview({ ...payment, ...patch });
    assert.deepEqual(decision.order, ["atlas", "boreal"]);
    assert.ok(
      decision.excluded.some(
        (p) => p.provider === "cobalt" && p.reason === "unsupported",
      ),
    );
  }
  assert.equal(
    (
      await call(
        "/v1/operations",
        { ...payment, currency: "JPY", boundTo: "cobalt" },
        {},
        409,
      )
    ).code,
    "no_eligible_provider",
  );
  const body = { ...payment, scenario: "timeout" };
  const expected = await preview(body);
  const [one, two] = await Promise.all(
    [1, 2].map(() => call("/v1/operations", body, { "idempotency-key": key })),
  );
  assert.deepEqual(one, two);
  assert.deepEqual(one.routing, expected);
  assert.equal(expected.order[0], "cobalt");
  await Promise.all([
    jobs.execution.processNext(),
    jobs.execution.processNext(),
  ]);
  const uncertain = await detail(one.id);
  assert.equal(uncertain.state, "unknown");
  assert.equal(uncertain.attempts.length, 1);
  await jobs.reconciliation.reconcile(0);
  assert.equal((await detail(one.id)).state, "succeeded");
  assert.equal(
    (
      await pool.query("SELECT id FROM simulator_effects WHERE operation=$1", [
        one.id,
      ])
    ).rowCount,
    1,
  );
  assert.equal(
    (await call("/v1/analytics")).series.at(-1).byProvider.cobalt,
    1,
  );
  assert.equal(
    (await call("/v1/operations?provider=cobalt")).items[0].id,
    one.id,
  );
  await publish(rule("boreal"));
  const child = await send({ ...payment, kind: "refund", parent: one.id });
  assert.deepEqual(child.routing.order, ["cobalt"]);
  assert.equal(child.state, "succeeded");
});
test("only a pre-send exclusion may fall back and dispatch rechecks the account", async () => {
  await activate("cobalt");
  await publish(rule("cobalt", "atlas"));
  const op = await send({ ...payment, scenario: "unavailable" });
  assert.deepEqual(
    op.attempts.map((a) => [a.provider, a.status]),
    [
      ["cobalt", "not_sent"],
      ["atlas", "confirmed"],
    ],
  );
  const stop = await create({ ...payment, boundTo: "cobalt" });
  await activate("cobalt", false);
  await jobs.execution.processNext();
  const blocked = await detail(stop.id);
  assert.equal(blocked.state, "failed");
  assert.deepEqual(
    blocked.attempts.map((a) => a.status),
    ["not_sent"],
  );
});
test("a sandbox adapter reads evidence outside row locks and receives its original reference on refund", async () => {
  await activate("fixture");
  await publish(rule("fixture", "atlas"));
  const op = await send(payment);
  assert.equal(op.state, "unknown");
  assert.equal(op.attempts.length, 1);
  assert.equal(sent.at(-1).id, op.attempts[0].id);
  let unlocked = false;
  probe = async (identity) => {
    const result = await pool.query(
      "SELECT id FROM operations WHERE id=$1 FOR UPDATE NOWAIT",
      [identity.operation],
    );
    unlocked = result.rowCount === 1;
    return { ...identity, status: "confirmed", reference: "partner-42" };
  };
  await jobs.reconciliation.reconcile(0);
  assert.ok(unlocked);
  const resolved = await detail(op.id);
  assert.equal(resolved.state, "succeeded");
  assert.equal(resolved.attempts[0].reference, "partner-42");
  await publish(rule("atlas"));
  const child = await send({
    ...payment,
    kind: "refund",
    parent: op.id,
    amount: 100,
  });
  assert.equal(child.state, "succeeded");
  assert.equal(sent.at(-1).parentReference, "partner-42");
  assert.equal(child.attempts[0].reference, "refund-1");
  await compareReport(catalog.simulations);
  assert.equal((await detail(op.id)).reviews.length, 0);
  assert.equal((await detail(child.id)).reviews.length, 0);
});
test("a verified callback wins a race with lookup, cannot cross tenants, and is consumed once", async () => {
  await activate("fixture");
  await publish(rule("fixture", "atlas"));
  const op = await send(payment);
  const event = {
    operation: op.id,
    amount: op.amount,
    currency: op.currency,
    eventId: randomUUID(),
    attempt: op.attempts[0].id,
    outcome: "succeeded",
    reference: "fixture-123",
  };
  const path = "/hooks/demo/fixture";
  const signature = {
    "fixture-signature": signed("demo", JSON.stringify(event)),
  };
  await call(path, event, {}, 401);
  const wrong = { ...event, amount: op.amount + 1 };
  await call(
    path,
    wrong,
    { "fixture-signature": signed("demo", JSON.stringify(wrong)) },
    409,
  );
  assert.equal((await detail(op.id)).state, "unknown");
  await call("/hooks/second/fixture", event, signature, 401);
  await call(
    "/hooks/second/fixture",
    event,
    { "fixture-signature": signed("second", JSON.stringify(event)) },
    404,
  );
  await call("/hooks/demo/cobalt", event, signature, 404);
  const generic = {
    eventId: event.eventId,
    attempt: event.attempt,
    outcome: event.outcome,
    provider: "fixture",
  };
  await call(
    "/hooks/demo",
    generic,
    { "Payrako-Signature": signed("demo", JSON.stringify(generic)) },
    401,
  );
  let received;
  probe = async (identity) => {
    received = await call(path, event, signature);
    return { ...identity, status: "declined" };
  };
  await jobs.reconciliation.reconcile(0);
  assert.deepEqual(received, { duplicate: false });
  assert.deepEqual(await call(path, event, signature), { duplicate: true });
  const final = await detail(op.id);
  assert.equal(final.state, "succeeded");
  assert.equal(final.attempts[0].reference, event.reference);
  assert.equal(
    final.events.filter((e) => e.payload.state === "succeeded").length,
    1,
  );
});
test("a mismatch stays unresolved until matching evidence arrives, without resending", async () => {
  await activate("fixture");
  await publish(rule("fixture", "atlas"));
  const before = sent.length;
  const op = await send(payment);
  probe = async (identity) => ({
    ...identity,
    amount: identity.amount + 1,
    status: "confirmed",
    reference: "wrong-amount",
  });
  await jobs.reconciliation.reconcile(0);
  const uncertain = await detail(op.id);
  assert.equal(uncertain.state, "unknown");
  assert.ok(uncertain.reviews.some((row) => row.reason === "mismatch"));
  probe = async (identity) => ({ ...identity, status: "declined" });
  await jobs.reconciliation.reconcile(0);
  assert.equal((await detail(op.id)).state, "failed");
  assert.equal(sent.length, before + 1);
});

test("a slower send can resolve after an inconclusive concurrent lookup", async () => {
  await activate("fixture");
  await publish(rule("fixture", "atlas"));
  probe = undefined;
  let mid;
  duringSend = async (input) => {
    await jobs.reconciliation.reconcile(0);
    mid = await detail(input.operation);
    return { status: "confirmed", reference: "late-ack" };
  };
  try {
    const op = await send(payment);
    assert.equal(mid.state, "unknown");
    assert.equal(op.state, "succeeded");
    assert.equal(op.attempts.length, 1);
    assert.equal(op.attempts[0].reference, "late-ack");
  } finally {
    duringSend = undefined;
  }
});
test("a policy with a retired connector remains readable and replaceable", async () => {
  const { version } = await call("/v1/rules");
  const prior = rule("retired", "atlas");
  await pool.query("INSERT INTO policies VALUES($1,$2,$3)", [
    "demo",
    version + 1,
    prior,
  ]);
  assert.deepEqual((await call("/v1/rules")).policy.order, prior.order);
  assert.deepEqual((await send(payment)).routing.order, ["atlas"]);
  await call("/v1/rules", { expected: version + 1, policy: prior }, {}, 400);
  assert.equal((await publish(rule("atlas", "boreal"))).version, version + 2);
});
