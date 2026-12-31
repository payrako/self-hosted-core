import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import * as fc from "fast-check";
import { pool, transaction, migrate } from "../dist/platform/postgres.js";
import { services, bind, sandboxSnapshot } from "../dist/bootstrap/wiring.js";
import { allocate } from "../dist/shared-kernel/money.js";
import { transition, view } from "../dist/modules/payments/public-api.js";
import { Command, Outcome, Schedule } from "../dist/transport/v1/schemas.js";
import { submission } from "../dist/transport/v1/commands.js";
import { signed, verify } from "../dist/modules/identity/public-api.js";
import {
  initial,
  validatePolicy,
} from "../dist/modules/routing/infrastructure/sandbox.js";
import { decide } from "../dist/modules/routing/public-api.js";
import { simulator } from "../dist/modules/connectors/infrastructure/simulator.js";
import { start } from "../dist/main.js";
const {
  payments,
  execution,
  routing,
  subscriptions,
  reconciliation,
  outcomes,
} = services();
const create = async (tenant, key, input) =>
  payments.create(tenant, key, submission(input, key));
const processNext = () => execution.processNext();
const ingest = (tenant, event) => outcomes.ingest(tenant, Outcome.parse(event));
const reconcile = (age) => reconciliation.reconcile(age);
const schedule = (tenant, key, input) => {
  return subscriptions.create(tenant, key, Schedule.parse(input));
};
const tick = () => subscriptions.tick();
let app, base;
const payment = { kind: "payment", amount: 100, currency: "EUR" };
const send = (path, data, key = randomUUID(), token = process.env.API_KEY) =>
  fetch(base + "/v1/" + path, {
    method: data ? "POST" : "GET",
    headers: {
      authorization: "Bearer " + token,
      "content-type": "application/json",
      "idempotency-key": key,
    },
    body: data ? JSON.stringify(data) : undefined,
  });
const lookup = (id) =>
  transaction(async (db) => view(await bind(db).operations.lock("demo", id)));
const run = async (input = payment) => {
  const op = await create("demo", randomUUID(), input);
  await processNext();
  return lookup(op.id);
};
const schema = "suite_" + randomUUID().replaceAll("-", "");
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
test("domain has no connector imports; distribution preserves units", () => {
  assert.doesNotMatch(
    readFileSync("src/modules/payments/domain/operation.ts", "utf8"),
    /stripe|adyen|nestjs|from ['"]pg['"]/i,
  );
  assert.deepEqual(allocate(100, 3), [34, 33, 33]);
  fc.assert(
    fc.property(
      fc.integer({ min: 20, max: 999999999999 }),
      fc.integer({ min: 2, max: 20 }),
      (amount, n) => allocate(amount, n).reduce((a, b) => a + b) === amount,
    ),
  );
  assert.throws(() => Command.parse({ ...payment, amount: 0.1 }));
  assert.throws(() => transition("succeeded", "processing"));
});
test("100 concurrent HTTP requests, tenant isolation, idempotency and replay", async () => {
  const key = randomUUID();
  const latencies = [];
  const responses = await Promise.all(
    Array.from({ length: 100 }, async () => {
      const start = performance.now(),
        r = await send("operations", payment, key);
      const body = await r.json();
      assert.equal(r.status, 201, JSON.stringify(body));
      latencies.push(performance.now() - start);
      return body.id;
    }),
  );
  latencies.sort((a, b) => a - b);
  console.log(
    "HTTP concurrency=100 ms p95=%d p99=%d",
    Math.round(latencies[94]),
    Math.round(latencies[98]),
  );
  assert.equal(new Set(responses).size, 1);
  const id = responses[0];
  assert.equal(
    (await send("operations", { ...payment, amount: 101 }, key)).status,
    409,
  );
  assert.equal(
    (await send("operations/" + id, null, key, process.env.SECOND_KEY)).status,
    404,
  );
  assert.equal(
    (await send("operations", { ...payment, environment: "live" })).status,
    400,
  );
  assert.equal((await send("operations", payment, key, "bad")).status, 401);
  await Promise.all([processNext(), processNext()]);
  assert.equal(
    (
      await pool.query("SELECT * FROM simulator_effects WHERE operation=$1", [
        id,
      ])
    ).rowCount,
    1,
  );
  const { attempts } = await (await send("operations/" + id)).json();
  const data = {
    eventId: randomUUID(),
    provider: attempts[0].provider,
    attempt: attempts[0].id,
    outcome: "succeeded",
  };
  assert.equal((await ingest("demo", data)).duplicate, false);
  assert.equal((await ingest("demo", data)).duplicate, true);
  await ingest("demo", { ...data, eventId: randomUUID(), outcome: "failed" });
  assert.equal((await lookup(id)).state, "succeeded");
  const body = JSON.stringify(data);
  verify("demo", body, signed("demo", body));
  assert.throws(() => verify("demo", body, signed("second", body)));
  assert.throws(() => verify("demo", body, signed("demo", body, 1)));
});
test("crash after remote commit: reconcile once, no fallback", async () => {
  const { id } = await create("demo", randomUUID(), payment);
  await assert.rejects(
    services({
      ...simulator,
      async send(dispatch) {
        await simulator.send(dispatch);
        throw Error("crash");
      },
    }).execution.processNext(),
    /crash/,
  );
  assert.equal((await lookup(id)).state, "processing");
  await processNext();
  await reconcile(0);
  await reconcile(0);
  assert.equal((await lookup(id)).state, "succeeded");
  assert.equal(
    (await pool.query("SELECT * FROM attempts WHERE operation=$1", [id]))
      .rowCount,
    1,
  );
  assert.equal(
    (
      await pool.query("SELECT * FROM simulator_effects WHERE operation=$1", [
        id,
      ])
    ).rowCount,
    1,
  );
  const lost = await run({ ...payment, scenario: "timeout" });
  assert.equal(lost.state, "unknown");
  await reconcile(0);
  assert.equal((await lookup(lost.id)).state, "succeeded");
});
test("routing is deterministic, versioned and fails closed", async () => {
  const before = await routing.read("demo");
  const request = { ...payment, scenario: "unavailable" };
  const op = await create("demo", randomUUID(), request);
  await routing.publish("demo", before.version, {
    ...initial,
    strategy: "latency",
  });
  await assert.rejects(routing.publish("demo", before.version, initial));
  await processNext();
  assert.equal((await lookup(op.id)).version, before.version);
  assert.equal((await lookup(op.id)).state, "succeeded");
  assert.equal(
    (
      await pool.query(
        "SELECT * FROM attempts WHERE operation=$1 AND status='not_sent'",
        [op.id],
      )
    ).rowCount,
    1,
  );
  const rule = validatePolicy({ ...initial, order: ["atlas"] });
  assert.equal(
    decide(
      rule,
      { ...payment, boundTo: "boreal" },
      ["atlas", "boreal"],
      sandboxSnapshot(rule, "binding"),
    ).order.length,
    0,
  );
  assert.throws(() =>
    validatePolicy({ ...initial, order: ["atlas", "atlas"] }),
  );
  await routing.publish("demo", before.version + 1, initial);
});
test("two competing refunds, partial capture, cancel and split", async () => {
  const auth = await run({ ...payment, capture: "manual" });
  const cap = await run({
    ...payment,
    kind: "capture",
    amount: 80,
    parent: auth.id,
  });
  assert.equal(cap.state, "succeeded");
  await run({ ...payment, kind: "cancel", parent: auth.id, amount: 20 });
  assert.equal((await lookup(auth.id)).state, "canceled");
  const op = await run();
  const results = await Promise.allSettled(
    [1, 2].map(() =>
      create("demo", randomUUID(), {
        ...payment,
        kind: "refund",
        parent: op.id,
        amount: 70,
      }),
    ),
  );
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  await processNext();
  const split = await run({
    ...payment,
    kind: "split",
    beneficiaries: ["sim_1", "sim_2", "sim_3"],
  });
  assert.deepEqual(split.split, [34, 33, 33]);
});
test("JPY payout requires separate approval; KWD transfer; unique due date", async () => {
  const p = await create("demo", randomUUID(), {
    ...payment,
    currency: "JPY",
    kind: "payout",
    to: "sim_receiver",
  });
  assert.equal((await send("operations/" + p.id + "/approve", {})).status, 403);
  assert.equal(
    (
      await send(
        "operations/" + p.id + "/approve",
        {},
        randomUUID(),
        process.env.AUDITOR_KEY,
      )
    ).status,
    201,
  );
  await processNext();
  assert.equal((await lookup(p.id)).state, "succeeded");
  assert.equal(
    (
      await run({
        ...payment,
        currency: "KWD",
        kind: "transfer",
        from: "sim_x",
        to: "sim_y",
      })
    ).state,
    "succeeded",
  );
  const mandate = "sim_" + randomUUID();
  const sub = await schedule("demo", randomUUID(), {
    currency: "JPY",
    amount: 100,
    first: new Date().toISOString(),
    periodDays: 7,
    timezone: "Europe/Paris",
    mandate,
  });
  await Promise.all([tick(), tick()]);
  assert.equal(
    (
      await pool.query(
        "SELECT * FROM operations WHERE request->>'mandate'=$1",
        [mandate],
      )
    ).rowCount,
    1,
  );
  await processNext();
  await pool.query("UPDATE schedules SET status='revoked' WHERE id=$1", [
    sub.id,
  ]);
});
test("account controls apply at dispatch and cannot affect the second tenant", async () => {
  const { id } = await create("demo", randomUUID(), {
    ...payment,
    boundTo: "atlas",
  });
  assert.equal(
    (await send("accounts", { provider: "atlas", enabled: false })).status,
    201,
  );
  await processNext();
  assert.equal((await lookup(id)).state, "failed");
  const preview = await (
    await send("simulate", {
      policy: initial,
      request: payment,
      key: "test-route",
    })
  ).json();
  assert.deepEqual(preview.order, ["boreal"]);
  const other = await (
    await send("accounts", null, randomUUID(), process.env.SECOND_KEY)
  ).json();
  assert.ok(other.enabled.includes("atlas"));
  await send("accounts", { provider: "atlas", enabled: true });
});
test("split refunds reserve exact shares, dispute prevents refund", async () => {
  const op = await run({
    ...payment,
    kind: "split",
    beneficiaries: ["sim_1", "sim_2", "sim_3"],
  });
  const refund = { ...payment, kind: "refund", parent: op.id };
  assert.deepEqual((await run({ ...refund, amount: 35 })).split, [34, 1, 0]);
  assert.deepEqual((await run({ ...refund, amount: 65 })).split, [0, 32, 33]);
  const dispute = await run();
  assert.equal(
    (await send("operations/" + dispute.id + "/cases", { action: "open" }))
      .status,
    201,
  );
  await assert.rejects(
    create("demo", randomUUID(), { ...refund, parent: dispute.id }),
    /disputed/,
  );
});
test("suspension blocks new charges, preserves replay and refunds", async () => {
  const idempotency = randomUUID(),
    op = await create("demo", idempotency, payment);
  await processNext();
  await pool.query("UPDATE tenants SET suspended=true WHERE tenant='demo'");
  try {
    assert.equal((await create("demo", idempotency, payment)).id, op.id);
    await assert.rejects(create("demo", randomUUID(), payment), /suspended/);
    assert.equal(
      (await run({ ...payment, kind: "refund", parent: op.id })).state,
      "succeeded",
    );
  } finally {
    await pool.query("UPDATE tenants SET suspended=false WHERE tenant='demo'");
  }
});

test("detail reflects pending reservations and partial captures", async () => {
  const detail = async (id) => (await send("operations/" + id)).json();
  const auth = await run({ ...payment, capture: "manual" });
  assert.deepEqual((await detail(auth.id)).actions, [
    { kind: "capture", remaining: 100 },
    { kind: "cancel", remaining: 100 },
  ]);
  const cap = await create("demo", randomUUID(), {
    ...payment,
    kind: "capture",
    amount: 73,
    parent: auth.id,
  });
  assert.equal((await detail(auth.id)).actions[0].remaining, 27);
  await processNext();
  await run({ ...payment, kind: "cancel", amount: 27, parent: auth.id });
  assert.deepEqual((await detail(auth.id)).actions, []);
  assert.deepEqual((await detail(cap.id)).actions, [
    { kind: "refund", remaining: 73 },
  ]);
  await run({ ...payment, kind: "refund", amount: 73, parent: cap.id });
  assert.deepEqual((await detail(cap.id)).actions, []);
});
test("activity is scoped, excludes samples and allows one replay of a dead delivery", async () => {
  const op = await run();
  const event = (
    await pool.query(
      "UPDATE events SET status='dead' WHERE operation=$1 AND revision=0 RETURNING id",
      [op.id],
    )
  ).rows[0];
  const path = "activity?status=dead";
  const timeline = await (await send(path)).json();
  assert.deepEqual(
    timeline.deliveries.map((d) => d.id),
    [event.id],
  );
  assert.equal(timeline.deliveries[0].operation, op.id);
  assert.equal("payload" in timeline.deliveries[0], false);
  assert.equal((await send("activity?status=sample")).status, 400);
  const second = await (
    await send(path, null, randomUUID(), process.env.SECOND_KEY)
  ).json();
  assert.deepEqual(second, { deliveries: [], reviews: [] });
  const replay = "events/" + event.id + "/replay";
  assert.equal(
    (await send(replay, {}, randomUUID(), process.env.SECOND_KEY)).status,
    409,
  );
  assert.equal((await send(replay, {})).status, 201);
  assert.equal((await send(replay, {})).status, 409);
  assert.equal((await lookup(op.id)).state, "succeeded");
});
