import { readFileSync } from "node:fs";
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pool, migrate } from "../dist/platform/postgres.js";
import { services, unitOfWork } from "../dist/bootstrap/wiring.js";
import { submission } from "../dist/transport/v1/commands.js";
import { Payments } from "../dist/modules/payments/public-api.js";
import { Outcomes } from "../dist/modules/execution/public-api.js";
import { simulator } from "../dist/modules/connectors/infrastructure/simulator.js";
import { signed } from "../dist/modules/identity/public-api.js";
import { start } from "../dist/main.js";

const schema = "invariants_" + randomUUID().replaceAll("-", "");
const app = services();
const tenant = "demo";
const payment = { kind: "payment", currency: "EUR", amount: 100 };
const create = (request = payment, key = randomUUID()) =>
  app.payments.create(tenant, key, submission(request));
const details = (id) => app.payments.detail(tenant, id);
let server, base;
before(async () => {
  pool.options.options = "-c search_path=" + schema;
  await pool.query("CREATE SCHEMA " + schema);
  await migrate();
  server = await start(0);
  base = await server.getUrl();
});
after(async () => {
  await server?.close();
  await pool.query("DROP SCHEMA " + schema + " CASCADE");
  await pool.end();
});
const request = (path, body, headers = {}) =>
  fetch(base + path, {
    method: body ? "POST" : "GET",
    headers: {
      authorization: "Bearer " + process.env.API_KEY,
      "content-type": "application/json",
      "Idempotency-Key": randomUUID(),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });

test("an outbox failure rolls back quota, intent and reservation, then the same key works", async () => {
  const failing = new Payments((command) =>
    unitOfWork((ports) =>
      command({
        ...ports,
        notify: async (...args) => {
          await ports.notify(...args);
          throw Error("outbox unavailable");
        },
      }),
    ),
  );
  const key = randomUUID();
  await assert.rejects(
    failing.create(tenant, key, submission(payment)),
    /outbox unavailable/,
  );
  for (const table of ["operations", "events", "usage_daily"]) {
    assert.equal((await pool.query("SELECT 1 FROM " + table)).rowCount, 0);
  }
  const parent = await create(payment, key);
  await app.execution.processNext();
  const refund = { ...payment, kind: "refund", parent: parent.id };
  await assert.rejects(
    failing.create(tenant, key, submission(refund)),
    /outbox unavailable/,
  );
  assert.deepEqual((await details(parent.id)).actions, [
    { kind: "refund", remaining: 100 },
  ]);
  const child = await create(refund, key);
  await app.execution.processNext();
  assert.equal((await details(child.id)).state, "succeeded");
});

test("a processor response committed while a receipt waits cannot create a false discrepancy", async () => {
  const op = await create({ ...payment, scenario: "timeout" });
  await app.execution.processNext();
  const {
    attempts: [attempt],
  } = await details(op.id);
  let first = true;
  const competing = new Outcomes((command) =>
    unitOfWork((ports) =>
      command({
        ...ports,
        attempts: {
          ...ports.attempts,
          async find(...args) {
            const observed = await ports.attempts.find(...args);
            if (first) {
              first = false;
              assert.equal(observed.status, "sent");
              // Another connection confirms between the lookup and acquisition of the operation lock.
              await app.reconciliation.reconcile(0);
            }
            return observed;
          },
        },
      }),
    ),
  );
  const event = {
    provider: attempt.provider,
    attempt: attempt.id,
    eventId: randomUUID(),
    outcome: "succeeded",
  };
  assert.deepEqual(await competing.ingest(tenant, event), { duplicate: false });
  const after = await details(op.id);
  assert.equal(after.state, "succeeded");
  assert.equal(after.reviews.length, 0);
  assert.equal(
    after.events.filter((e) => e.payload.state === "succeeded").length,
    1,
  );
  const body = JSON.stringify(event);
  const path = "/hooks/" + tenant;
  assert.equal(
    (
      await request(path, event, {
        "Payrako-Signature": signed("second", body),
      })
    ).status,
    401,
  );
  const received = await request(path, event, {
    "Payrako-Signature": signed(tenant, body),
  });
  assert.equal(received.status, 201);
  assert.deepEqual(await received.json(), { duplicate: true });
});

test("competing signed events produce one receipt, one settlement and no second attempt", async () => {
  const op = await create({ ...payment, scenario: "timeout" });
  await app.execution.processNext();
  const {
    attempts: [a],
  } = await details(op.id);
  const body = {
    provider: a.provider,
    attempt: a.id,
    eventId: randomUUID(),
    outcome: "succeeded",
  };
  const headers = { "Payrako-Signature": signed(tenant, JSON.stringify(body)) };
  const deliveries = await Promise.all(
    Array.from({ length: 8 }, async () => {
      const response = await request("/hooks/demo", body, headers);
      assert.equal(response.status, 201);
      return response.json();
    }),
  );
  assert.equal(deliveries.filter((d) => !d.duplicate).length, 1);
  const final = await details(op.id);
  assert.equal(final.attempts.length, 1);
  assert.equal(
    final.events.filter((e) => e.payload.state === "succeeded").length,
    1,
  );
  assert.equal(await app.execution.processNext(), false);
});

test("checkout tokens are single-use under contention and expired checkouts never dispatch", async () => {
  const pending = await create({ ...payment, scenario: "action" });
  const { link } = await (await request("/v1/operations/" + pending.id)).json();
  const path = "/checkout/" + link;
  assert.deepEqual(await (await request(path)).json(), {
    amount: 100,
    currency: "EUR",
  });
  const confirmations = await Promise.all([
    request(path, {}),
    request(path, {}),
  ]);
  assert.deepEqual(confirmations.map((r) => r.status).sort(), [201, 410]);
  await app.execution.processNext();
  assert.equal((await details(pending.id)).attempts.length, 1);
  const expired = await create({ ...payment, scenario: "action" });
  await pool.query(
    "UPDATE operations SET created_at=now()-interval '16 minutes' WHERE id=$1",
    [expired.id],
  );
  await assert.rejects(
    app.payments.checkout(tenant, expired.id, true),
    /link_unavailable/,
  );
  await app.reconciliation.reconcile();
  assert.equal((await details(expired.id)).state, "expired");
  assert.equal(await app.execution.processNext(), false);
});

test("failed refunds release the reservation, successful retries stay on the original provider", async () => {
  const parent = await create({ ...payment, boundTo: "boreal" });
  await app.execution.processNext();
  const refund = { ...payment, kind: "refund", parent: parent.id };
  const failed = await create({ ...refund, scenario: "decline" });
  await app.execution.processNext();
  assert.equal((await details(failed.id)).state, "failed");
  await app.merchants.update(tenant, "boreal", false);
  try {
    await assert.rejects(create(refund), /parent_provider_disabled/);
  } finally {
    await app.merchants.update(tenant, "boreal", true);
  }
  const accepted = await create(refund);
  assert.deepEqual(accepted.routing.order, ["boreal"]);
  await app.execution.processNext();
  assert.equal((await details(accepted.id)).attempts[0].provider, "boreal");
  assert.deepEqual((await details(parent.id)).actions, []);
});

test("mismatched and absent effects remain unresolved and cannot trigger fallback", async () => {
  for (const reason of ["mismatch", "missing"]) {
    const op = await create();
    const worker = services({
      ...simulator,
      async send(dispatch) {
        if (reason === "mismatch")
          await simulator.send({ ...dispatch, amount: dispatch.amount + 1 });
        return { status: "unknown" };
      },
    }).execution;
    await worker.processNext();
    await Promise.all([
      app.reconciliation.reconcile(0),
      app.reconciliation.reconcile(0),
    ]);
    assert.equal(await app.execution.processNext(), false);
    const current = await details(op.id);
    assert.equal(current.state, "unknown");
    assert.equal(current.attempts.length, 1);
    assert.deepEqual(
      current.reviews.map((row) => row.reason),
      [reason],
    );
  }
});

test("each declared endpoint is mounted with its v1 authentication boundary", async () => {
  const { paths } = JSON.parse(
    readFileSync("contracts/0.1.0/openapi.json", "utf8"),
  );
  for (const [pattern, methods] of Object.entries(paths)) {
    for (const method of Object.keys(methods)) {
      const path = pattern
        .replace("{tenant}", "demo")
        .replace("{id}", randomUUID())
        .replace("{token}", "invalid");
      const response = await fetch(base + path, {
        method: method.toUpperCase(),
      });
      const body = await response.json();
      const label = method + " " + pattern;
      if (pattern === "/health") {
        assert.deepEqual(body, { status: "ok", environment: "sandbox" });
        continue;
      }
      const code = pattern.startsWith("/checkout")
        ? "invalid_link"
        : pattern.startsWith("/hooks")
          ? "invalid_signature"
          : "unauthorized";
      assert.equal(response.status, code === "invalid_link" ? 404 : 401, label);
      assert.equal(body.code, code, label);
      assert.ok(body.requestId, label);
      assert.equal(body.requestId, response.headers.get("x-request-id"), label);
    }
  }
});
