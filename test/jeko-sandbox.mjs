import test, { before, after } from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { randomUUID, createHmac } from "node:crypto";
import assert from "node:assert/strict";
import { pool, migrate } from "../dist/platform/postgres.js";
import { localAccount } from "../dist/psp/jeko/local.js";

const schema = "mobile_" + randomUUID().replaceAll("-", "");
assert.equal(process.env.PAYRAKO_ENV, "sandbox");
const calls = [];
const requests = new Map();
let rejectCreation = false;
const provider = createServer(async (req, res) => {
  const headers = req.headers;
  const account = localAccount("demo", origin);
  if (
    headers["x-api-key"] !== account.apiKey ||
    headers["x-api-key-id"] !== account.apiKeyId
  ) {
    res.writeHead(401).end();
    return;
  }
  calls.push(req.method);
  res.setHeader("Content-Type", "application/json");
  if (req.method === "POST") {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const { reference, storeId, paymentDetails } = JSON.parse(raw);
    const id = randomUUID();
    const row = {
      id,
      storeId,
      reference,
      type: "redirect",
      paymentMethod: paymentDetails.data.paymentMethod,
      status: "pending",
      redirectUrl: origin + "/operator/" + id,
    };
    requests.set(id, row);
    if (rejectCreation) {
      res
        .writeHead(400)
        .end(JSON.stringify({ id: "third_party_payment_provider_error" }));
      return;
    }
    res.setHeader("Retry-After", "75");
    res.writeHead(201).end(JSON.stringify(row));
    return;
  }
  const p = requests.get(req.url.split("/").at(-1));
  res.setHeader("Retry-After", "90");
  res.end(JSON.stringify(p));
});
let origin, base, app, jobs;
before(async () => {
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  origin = "http://127.0.0.1:" + provider.address().port;
  process.env.PAYRAKO_SANDBOX_CONNECTORS = "jeko";
  process.env.PAYRAKO_JEKO_EMULATOR = origin;
  process.env.PAYRAKO_JEKO_BROWSER = origin;
  const { start } = await import("../dist/main.js");
  jobs = (await import("../dist/bootstrap/wiring.js")).services();
  pool.options.options = "-c search_path=" + schema;
  await pool.query("CREATE SCHEMA " + schema);
  await migrate();
  app = await start(0);
  base = await app.getUrl();
  await api("/v1/accounts", { provider: "jeko", enabled: true });
  await api("/v1/rules", {
    expected: 1,
    policy: {
      schema: 1,
      strategy: "priority",
      order: ["jeko", "atlas", "boreal"],
      fallback: true,
    },
  });
});
after(async () => {
  provider.close();
  await app?.close();
  await pool.query("DROP SCHEMA " + schema + " CASCADE");
  await pool.end();
});
async function api(path, body, expected = body ? 201 : 200, headers = {}) {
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
  const data = await res.json();
  assert.equal(res.status, expected, path + " " + data.code);
  return data;
}
const direct = { paymentMethod: "wave", payerPhone: "+2250700000000" };
const payment = {
  kind: "payment",
  currency: "XOF",
  amount: 1250,
  boundTo: "jeko",
  direct,
};
const detail = (id) => api("/v1/operations/" + id);
function receipt(p, patch = {}, status = 200, tenant = "demo") {
  const data = {
    transactionDetails: { id: p.id, reference: p.reference },
    paymentMethod: p.paymentMethod,
    storeId: p.storeId,
    amount: { amount: 125000, currency: "XOF" },
    transactionType: "payment",
    status: "success",
    id: "txn_test",
    ...patch,
  };
  const sig = createHmac("sha256", localAccount(tenant, origin).webhookSecret)
    .update(JSON.stringify(data))
    .digest("hex");
  return api("/hooks/" + tenant + "/jeko", data, status, {
    "Jeko-Event": "TRANSACTION_COMPLETED",
    "Jeko-Signature": sig,
  });
}
const immediate = (id) =>
  pool.query("UPDATE attempts SET next_check_at=now() WHERE operation=$1", [
    id,
  ]);
test("direct collection requires valid details and an explicit processor, while unbound orders skip direct PSPs", async () => {
  const accounts = await api("/v1/accounts");
  assert.deepEqual(accounts.direct.jeko.methods, [
    "orange",
    "wave",
    "djamo",
    "mtn",
    "moov",
  ]);
  for (const patch of [
    { boundTo: "atlas" },
    { boundTo: undefined },
    { direct: undefined },
    { currency: "EUR" },
    { capture: "manual" },
    { scenario: "action" },
    { direct: { ...direct, forceProviderDirect: false } },
    { forceProviderDirect: false },
    { direct: { ...direct, successUrl: "https://unsafe.example" } },
    { direct: { ...direct, payerPhone: "0700000000" } },
    { direct: { ...direct, paymentMethod: "card" } },
  ]) {
    await api("/v1/operations", { ...payment, ...patch }, 400);
  }
  const req = { kind: "payment", currency: "XOF", amount: 1250 };
  const { policy } = await api("/v1/rules");
  const preview = async (request) =>
    api("/v1/simulate", { request, policy, key: "order-001" });
  assert.deepEqual((await preview(req)).order, ["atlas", "boreal"]);
  assert.deepEqual((await preview(payment)).order, ["jeko"]);
  assert.equal(calls.length, 0);
});
test("operator URL and phone protected in storage, one attempt under contention, scoped callbacks settle once", async () => {
  const headers = { "idempotency-key": randomUUID() };
  const [a, b] = await Promise.all(
    [1, 2].map(() => api("/v1/operations", payment, 201, headers)),
  );
  assert.equal(a.id, b.id);
  const queued = await pool.query(
    "SELECT request FROM operations WHERE id=$1",
    [a.id],
  );
  assert.ok(!JSON.stringify(queued.rows).includes(direct.payerPhone));
  assert.equal(
    (
      await api(
        "/v1/operations",
        { ...payment, direct: { ...direct, payerPhone: "+2250500000000" } },
        409,
        headers,
      )
    ).code,
    "idempotency_conflict",
  );
  const count = calls.length;
  await Promise.all([
    jobs.execution.processNext(),
    jobs.execution.processNext(),
  ]);
  assert.deepEqual(calls.slice(count), ["POST"]);
  const op = await detail(a.id);
  assert.equal(op.state, "processing");
  assert.equal(op.link, undefined);
  assert.ok(!JSON.stringify(op).includes(direct.payerPhone));
  const p = requests.get(op.attempts[0].reference);
  assert.deepEqual(op.nextAction, {
    type: "redirect",
    paymentMethod: "wave",
    url: p.redirectUrl,
  });
  const {
    rows: [stored],
  } = await pool.query(
    "SELECT o.request,a.next_action,a.next_check_at>now()+interval '60 seconds' AS waiting FROM operations o JOIN attempts a ON a.operation=o.id WHERE o.id=$1",
    [a.id],
  );
  assert.equal(stored.request.direct.payerPhone, undefined);
  assert.ok(stored.waiting && !stored.next_action.includes(p.redirectUrl));
  assert.equal(await jobs.reconciliation.reconcile(0), 0);
  await receipt(p, { amount: { amount: 900, currency: "XOF" } }, 409);
  await receipt(p, {}, 401, "second");
  await receipt({ ...p, id: randomUUID() }, {}, 409);
  await receipt(
    {
      ...p,
      reference: p.reference.replace(/_wave$/, "_mtn"),
      paymentMethod: "mtn",
    },
    {},
    409,
  );
  const results = await Promise.all([receipt(p), receipt(p)]);
  assert.deepEqual(results.map((r) => r.duplicate).sort(), [false, true]);
  const final = await detail(a.id);
  assert.equal(final.state, "succeeded");
  assert.equal(final.nextAction, undefined);
  assert.deepEqual(final.actions, []);
  assert.equal(final.attempts.length, 1);
  assert.equal(
    final.events.filter((e) => e.payload.state === "succeeded").length,
    1,
  );
  assert.equal(
    (
      await pool.query("SELECT next_action FROM attempts WHERE operation=$1", [
        a.id,
      ])
    ).rows[0].next_action,
    null,
  );
  assert.equal((await api("/v1/operations", payment, 201, headers)).id, a.id);
});
test("worker restart respects Retry-After and confirms a missed USSD callback by lookup", async () => {
  const { id } = await api("/v1/operations", {
    ...payment,
    direct: { ...direct, paymentMethod: "moov", payerPhone: "2250100000000" },
  });
  await jobs.execution.processNext();
  const row = await detail(id);
  assert.deepEqual(row.nextAction, { type: "ussd", paymentMethod: "moov" });
  const p = requests.get(row.attempts[0].reference);
  const recovered = (await import("../dist/bootstrap/wiring.js")).services();
  await immediate(id);
  await recovered.reconciliation.reconcile(0);
  assert.equal((await detail(id)).reviews.length, 0);
  assert.equal(await recovered.reconciliation.reconcile(0), 0);
  p.status = "success";
  p.transaction = {
    id: "txn_2",
    amount: { amount: 125000, currency: "XOF" },
    status: "success",
  };
  await immediate(id);
  await recovered.reconciliation.reconcile(0);
  assert.equal((await detail(id)).state, "succeeded");
  assert.deepEqual(calls.slice(-3), ["POST", "GET", "GET"]);
});
test("a consumed reference never causes fallback, and a late authenticated success can still resolve it", async () => {
  const count = calls.length;
  rejectCreation = true;
  const { id } = await api("/v1/operations", payment);
  try {
    await jobs.execution.processNext();
  } finally {
    rejectCreation = false;
  }
  const paymentRequest = [...requests.values()].at(-1);
  await jobs.reconciliation.reconcile(0);
  const failed = await detail(id);
  assert.equal(failed.state, "unknown");
  assert.equal(failed.attempts.length, 1);
  assert.deepEqual(calls.slice(count), ["POST"]);
  await receipt(paymentRequest);
  assert.equal((await detail(id)).state, "succeeded");
});

test("expiration hides the link but a late success settles exactly once, with conflicting references flagged", async () => {
  const { id } = await api("/v1/operations", payment);
  const before = calls.length;
  await jobs.execution.processNext();
  const first = await detail(id);
  const p = requests.get(first.attempts[0].reference);
  p.status = "error";
  p.errorReason = "EXPIRED";
  await immediate(id);
  await jobs.reconciliation.reconcile(0);
  const expired = await detail(id);
  assert.equal(expired.state, "unknown");
  assert.equal(expired.nextAction, undefined);
  assert.equal(expired.actions.length, 0);
  await receipt(p);
  await receipt({ ...p, id: randomUUID() });
  const final = await detail(id);
  assert.equal(final.state, "succeeded");
  assert.equal(final.attempts[0].reference, p.id);
  assert.ok(
    final.reviews.some((review) => review.reason === "contradictory_event"),
  );
  assert.deepEqual(calls.slice(before), ["POST", "GET"]);
});

test("an authenticated callback racing a status lookup cannot settle the same collection twice", async () => {
  const { id } = await api("/v1/operations", payment);
  await jobs.execution.processNext();
  const first = await detail(id);
  const p = requests.get(first.attempts[0].reference);
  p.status = "success";
  p.transaction = {
    id: "txn_test",
    status: "success",
    amount: { amount: 125000, currency: "XOF" },
  };
  await immediate(id);
  await Promise.all([jobs.reconciliation.reconcile(0), receipt(p)]);
  const current = await detail(id);
  assert.equal(current.state, "succeeded");
  assert.equal(
    current.events.filter((e) => e.payload.state === "succeeded").length,
    1,
  );
  assert.equal(current.reviews.length, 0);
  assert.equal(current.attempts.length, 1);
  assert.equal(current.nextAction, undefined);
});
