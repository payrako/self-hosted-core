import { readFileSync } from "node:fs";
import { fixture } from "./support/hosted.mjs";
import { before, beforeEach, after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes, createHmac } from "node:crypto";
import { liveRuntime, startLive } from "../dist/bootstrap/live.js";
import { senders } from "../dist/modules/notifications/infrastructure/providers.js";
import { cleanNotices } from "../dist/modules/notifications/infrastructure/outbox.js";
import { liveReceiver } from "../dist/modules/webhooks/infrastructure/live-http.js";
import { readers } from "../dist/modules/statement-sync/infrastructure/readers.js";
import { rotateLive } from "../dist/bootstrap/rewrap-live.js";
import { liveJeko } from "../dist/psp/jeko/live.js";
import { keyring } from "../dist/modules/credentials/infrastructure/envelope.js";
import { secrets } from "../dist/modules/identity/infrastructure/secrets.js";
import { migrate, pool } from "../dist/platform/postgres.js";

const schema = "live_" + randomUUID().replaceAll("-", "");
const password = "test-" + randomUUID();
let token, other, viewer;
const key = () => randomBytes(32).toString("hex");
const initial = "one:" + key(),
  rotated = "two:" + key() + "," + initial;
const account = { apiKey: key(), apiKeyId: randomUUID() },
  hook = key();
const shop = { id: randomUUID(), name: "Atelier" },
  alternate = { id: randomUUID(), name: "Deux" };
const urls = {
  successUrl: "https://shop.example.org/paid",
  errorUrl: "https://shop.example.org/error",
  webhookSecret: hook,
};
let app,
  base,
  runtime,
  posts = 0,
  reads = 0,
  mode = "pending",
  last,
  usedKey;
const rows = new Map();
const client = liveJeko(async (url, init) => {
  assert.equal(url.origin, "https://api.jeko.africa");
  assert.equal(init.redirect, "error");
  usedKey = init.headers["X-API-KEY"];
  if (init.headers["X-API-KEY-ID"] !== account.apiKeyId)
    return Response.json({}, { status: 401 });
  if (url.pathname.endsWith("/stores")) return Response.json([shop, alternate]);
  if (init.method === "GET") {
    reads++;
    const row = rows.get(url.pathname.split("/").at(-1));
    if (!row) return Response.json({}, { status: 404 });
    return Response.json({
      ...row,
      status: "success",
      transaction: {
        id: randomUUID(),
        status: "success",
        amount: { currency: "XOF", amount: mode === "mismatch" ? 100 : 10000 },
      },
    });
  }
  posts++;
  const body = JSON.parse(init.body);
  assert.equal(body.amountCents, 10000);
  assert.equal(body.storeId, shop.id);
  assert.equal(body.paymentDetails.data.forceProviderDirect, true);
  assert.equal(body.paymentDetails.data.payerPhone, "+2250700000000");
  assert.equal(body.paymentDetails.data.successUrl, urls.successUrl);
  last = {
    id: randomUUID(),
    storeId: shop.id,
    type: "redirect",
    paymentMethod: body.paymentDetails.data.paymentMethod,
    reference: body.reference,
    status: "pending",
  };
  rows.set(last.id, last);
  if (mode === "timeout") throw Error("offline");
  if (mode === "firstHook") assert.equal(await webhook(last), 200);
  return Response.json(
    { ...last, redirectUrl: "https://pay.wave.com/temporary-private-link" },
    { headers: { "Retry-After": "120" } },
  );
});
const hosted = [fixture("stripe"), fixture("adyen")];
const enabledTenants = new Set();
const canRefund = new Set();
const canBill = new Set();
const canSubscribe = new Set();
const canDispute = new Set();
const intentKey = key();
const checkoutKey = key();
let activeKeys;
const shipments = [];
let modeDelivery = "ok";
const receiver = liveReceiver(
  async () => ["93.184.216.34"],
  async (url, ip, body, headers) => {
    shipments.push({ url, ip, body, headers, event: JSON.parse(body) });
    return {
      code: modeDelivery === "fail" ? 503 : 200,
      ack: modeDelivery === "ack" ? undefined : headers["webhook-id"],
    };
  },
);
let fetchStatement = async () => {
  throw Error("No external statements");
};
async function start(input) {
  activeKeys = input;
  runtime = liveRuntime(
    [client, ...hosted.map((f) => f.adapter)],
    input,
    1000,
    1000,
    receiver,
    readers((...args) => fetchStatement(...args)),
    senders((url, init) => noticeTransport(url, init)),
    undefined,
    "https://alerts.example.org",
    {
      enabled: (tenant) => enabledTenants.has(tenant),
      refunds: (tenant) => canRefund.has(tenant),
      billing: (t) => canBill.has(t),
      subscriptions: (t) => canSubscribe.has(t),
      disputes: (t) => canDispute.has(t),
      refundLimit: 5,
      dailyLimit: 2,
      intentKey,
      checkout: {
        origin: "https://pay.example.org",
        secret: checkoutKey,
        urls: {},
      },
    },
  );
  app = await startLive(runtime, 0, "127.0.0.1", false);
  base = await app.getUrl();
}
before(async () => {
  pool.options.options = "-c search_path=" + schema;
  await pool.query("CREATE SCHEMA " + schema);
  await migrate();
  await migrate();
  await start(initial);
});
after(async () => {
  await app?.close();
  await pool.query("DROP SCHEMA " + schema + " CASCADE");
  await pool.end();
});
async function member(auth) {
  const {
    rows: [{ id }],
  } = await pool.query(
    "INSERT INTO people(email,name,password_hash) VALUES($1,'Test',$2) RETURNING id",
    [randomUUID() + "@example.com", await secrets.password(password)],
  );
  await pool.query("INSERT INTO sessions(person,digest) VALUES($1,$2)", [
    id,
    secrets.digest(auth),
  ]);
  return id;
}
const personToken = async () => {
  const person = await member(token);
  await pool.query("INSERT INTO sessions(person,digest) VALUES($1,$2)", [
    person,
    secrets.digest(other),
  ]);
  return person;
};
let person, reader;
async function newIdentity() {
  token = secrets.token();
  other = secrets.token();
  viewer = secrets.token();
  person = await personToken();
  reader = await member(viewer);
}
beforeEach(async () => {
  await newIdentity();
  mode = "pending";
  modeDelivery = "ok";
});
async function merchant() {
  const tenant = randomUUID();
  const {
    rows: [{ id }],
  } = await pool.query(
    "INSERT INTO organizations(name,owner_id) VALUES('Shop',$1) RETURNING id",
    [person],
  );
  await pool.query(
    "INSERT INTO memberships(organization,person,role) VALUES($1,$2,'viewer')",
    [id, reader],
  );
  await pool.query("INSERT INTO tenants(tenant) VALUES($1)", [tenant]);
  await pool.query(
    "INSERT INTO merchant_profiles(tenant,organization,name,country,currency) VALUES($1,$2,'Test','CI','XOF')",
    [tenant, id],
  );
  return tenant;
}
async function request(tenant, command, auth = token, provider = "jeko") {
  const res = await fetch(base + "/v1/live/" + provider, {
    method: command ? "POST" : "GET",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + auth,
      "Payrako-Merchant": tenant,
    },
    body: JSON.stringify(command),
  });
  assert.equal(res.headers.get("cache-control"), "private, no-store");
  const value = await res.json();
  assert.ok(
    !JSON.stringify(value).includes(account.apiKey) &&
      !JSON.stringify(value).includes(hook) &&
      hosted.every(
        (f) =>
          ![f.keys.apiKey, f.webhookSecret].some((s) =>
            JSON.stringify(value).includes(s),
          ),
      ),
  );
  return value;
}
const discover = (tenant, version = 0, keys = account) =>
  request(tenant, { action: "discover", version, ...keys });
const config = (ticket, storeId = shop.id) => ({
  action: "configure",
  ticket,
  storeId,
  ...urls,
  password,
});
const setup = async (tenant, version = 0, keys = account) => {
  const { ticket } = await discover(tenant, version, keys);
  assert.deepEqual(await request(tenant, config(ticket)), { ok: true });
};
const order = (version = 1) => ({
  action: "prepare",
  version,
  phone: "2250700000000",
  method: "wave",
  amount: 100,
  orderId: randomUUID(),
});
const confirm = (ticket) => ({
  action: "confirm",
  ticket,
  consent: true,
  password,
});
async function send(tenant, draft = order()) {
  const { ticket } = await request(tenant, draft);
  assert.deepEqual(await request(tenant, confirm(ticket)), { ok: true });
  return (await request(tenant)).collections[0];
}
async function webhook(
  row,
  tenant = hookTenant,
  amount = 10000,
  secret = hook,
) {
  const body = JSON.stringify(
    {
      id: randomUUID(),
      amount: { amount, currency: "XOF" },
      status: "success",
      transactionType: "payment",
      storeId: row.storeId,
      paymentMethod: row.paymentMethod,
      transactionDetails: { id: row.id, reference: row.reference },
    },
    null,
    2,
  );
  return (
    await fetch(base + "/hooks/live/" + tenant + "/jeko", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Jeko-Event": "TRANSACTION_COMPLETED",
        "Jeko-Signature": createHmac("sha256", secret)
          .update(body)
          .digest("hex"),
      },
      body,
    })
  ).status;
}
let hookTenant;
test("personal managers only, no fallback from test keys, no store or tenant injection", async () => {
  const a = await merchant(),
    b = await merchant();
  for (const auth of [process.env.API_KEY, "prk_test_" + key(), viewer])
    assert.match(
      (await request(a, undefined, auth)).code,
      /unauthorized|forbidden/,
    );
  assert.equal((await request("demo")).code, "forbidden");
  assert.equal(
    (await discover(a, 0, { ...account, apiKeyId: key() })).code,
    "live_credentials",
  );
  const { ticket } = await discover(a);
  assert.equal((await request(b, config(ticket))).code, "setup_expired");
  assert.equal((await request(a, config(ticket), other)).code, "setup_expired");
  assert.equal(
    (await request(a, config(ticket, randomUUID()))).code,
    "invalid_store",
  );
  assert.equal(
    (await request(a, { ...config(ticket), successUrl: "http://localhost/" }))
      .code,
    "invalid_request",
  );
  assert.equal(
    (await request(a, { ...config(ticket), password: key() })).code,
    "invalid_credentials",
  );
  assert.deepEqual(await request(a, config(ticket)), { ok: true });
  assert.equal((await request(b)).binding, null);
  assert.deepEqual(
    await request(a, { action: "verify", password, version: 1 }),
    { ok: true },
  );
  const {
    rows: [row],
  } = await pool.query(
    'SELECT version,key_id AS "keyId",wrapped_key AS "wrappedKey",ciphertext FROM live_provider_secrets WHERE tenant=$1',
    [a],
  );
  const context = { tenant: a, provider: "jeko", version: 1 };
  assert.throws(() => keyring(initial).open(context, row));
  assert.throws(() =>
    keyring(initial, "live").open({ ...context, tenant: b }, row),
  );
  assert.equal(
    keyring(initial, "live").open(context, row).apiKey,
    account.apiKey,
  );
  assert.equal(
    (await pool.query("SELECT * FROM provider_secrets")).rowCount,
    0,
  );
});
test("review is scoped, invalidated by replacement, consent required, simultaneous confirmations send once", async () => {
  const t = await merchant();
  await setup(t);
  const draft = order();
  assert.equal(
    (await request(t, { ...draft, amount: 1001 })).code,
    "invalid_request",
  );
  assert.equal(
    (await request(t, { ...draft, phone: "1234" })).code,
    "invalid_phone",
  );
  const old = await request(t, draft);
  const newKey = key();
  await setup(t, 1, { ...account, apiKey: newKey });
  assert.equal((await request(t, confirm(old.ticket))).code, "stale_version");
  const { ticket } = await request(t, { ...draft, version: 2 });
  assert.equal(
    (await request(t, { ...confirm(ticket), consent: false })).code,
    "invalid_request",
  );
  assert.equal(
    (await request(t, confirm(ticket), other)).code,
    "setup_expired",
  );
  const count = posts;
  const replies = await Promise.all([
    request(t, confirm(ticket)),
    request(t, confirm(ticket)),
  ]);
  assert.deepEqual(replies, [{ ok: true }, { ok: true }]);
  assert.equal(posts, count + 1);
  assert.equal(usedKey, newKey);
  const again = await request(t, { ...draft, version: 2 });
  assert.equal(
    (await request(t, confirm(again.ticket))).code,
    "live_duplicate",
  );
  assert.equal(posts, count + 1);
  assert.match(
    (await request(t)).collections[0].nextAction.url,
    /pay.wave.com/,
  );
  const sql = await pool.query(
    "SELECT * FROM live_collections WHERE tenant=$1",
    [t],
  );
  assert.doesNotMatch(
    JSON.stringify(sql.rows),
    /2250700000000|temporary-private-link/,
  );
  const readsBefore = reads;
  await request(t, { action: "check", id: ticket });
  assert.equal(reads, readsBefore);
});
test("after timeout no second send, only signed matching receipts settle, duplicates are inert", async () => {
  const t = await merchant();
  await setup(t);
  mode = "timeout";
  const attempt = await send(t);
  assert.equal(attempt.status, "unknown");
  const row = last;
  assert.equal(await webhook(row, t, 10000, key()), 401);
  assert.equal(await webhook(row, t, 900), 409);
  assert.equal((await request(t)).collections[0].status, "unknown");
  assert.equal(await webhook(row, t), 200);
  assert.equal(await webhook(row, t), 200);
  assert.equal((await request(t)).collections[0].status, "confirmed");
  assert.equal(
    (
      await pool.query(
        "SELECT 1 FROM credential_events WHERE tenant=$1 AND action='live.confirmed'",
        [t],
      )
    ).rowCount,
    1,
  );
  mode = "pending";
});
test("console production overview is scoped, never dispatches, and counts only confirmed gross", async () => {
  const tenant = await merchant(),
    otherTenant = await merchant();
  await setup(tenant);
  const paid = await send(tenant);
  assert.equal(await webhook(last, tenant), 200);
  await send(tenant);
  const postsBefore = posts;
  const {
    rows: [session],
  } = await pool.query("SELECT id FROM sessions WHERE digest=$1", [
    secrets.digest(token),
  ]);
  const previous = process.env.PAYRAKO_CONSOLE_PRODUCTION;
  process.env.PAYRAKO_CONSOLE_PRODUCTION = tenant;
  try {
    const headers = {
      Authorization: "Bearer " + token,
      "Payrako-Person": person,
      "Payrako-Merchant": tenant,
      "Payrako-Session": session.id,
      "Payrako-Environment": "production",
      "Payrako-Revision": "1",
    };
    const read = (patch = {}) =>
      fetch(base + "/v1/live/overview", { headers: { ...headers, ...patch } });
    assert.equal((await read()).status, 409);
    await pool.query(
      "INSERT INTO console_environments(session_id,tenant,environment,version) VALUES($1,$2,'production',1)",
      [session.id, tenant],
    );
    assert.equal(
      (await read({ "Payrako-Environment": "sandbox" })).status,
      409,
    );
    assert.equal((await read({ "Payrako-Revision": "0" })).status, 409);
    assert.equal((await read({ "Payrako-Merchant": otherTenant })).status, 409);
    assert.equal(
      (await read({ Authorization: "Bearer " + other })).status,
      409,
    );
    assert.equal(
      (
        await fetch(base + "/v1/live/overview", {
          headers: {
            Authorization: "Bearer " + token,
            "Payrako-Merchant": tenant,
          },
        })
      ).status,
      409,
    );
    const view = await (await read()).json();
    assert.equal(view.environment, "production");
    assert.equal(
      view.days.reduce((n, x) => n + x.confirmed, 0),
      1,
    );
    assert.equal(
      view.days.reduce((n, x) => n + x.pending, 0),
      1,
    );
    assert.equal(
      view.days.reduce((n, x) => n + BigInt(x.gross), 0n),
      BigInt(paid.amount),
    );
    assert.equal(view.days[0].currency, "XOF");
    assert(!JSON.stringify(view).includes(paid.orderId));
    const ledger = (filter, patch = {}) =>
      fetch(base + "/v1/live/operations", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json", ...patch },
        body: JSON.stringify({ limit: 1, ...filter }),
      });
    assert.equal(
      (await ledger({}, { "Payrako-Merchant": otherTenant })).status,
      409,
    );
    assert.equal((await ledger({}, { "Payrako-Revision": "0" })).status, 409);
    assert.equal((await ledger({ limit: 51 })).status, 400);
    assert.equal((await ledger({ tenant: otherTenant })).status, 400);
    const first = await (await ledger({})).json();
    assert.equal(first.items.length, 1);
    assert.equal(first.next, first.items[0].id);
    const second = await (await ledger({ before: first.next })).json();
    assert.equal(second.next, null);
    assert.equal(second.items[0].id, paid.id);
    assert.deepEqual(
      await (
        await ledger({
          search: paid.orderId,
          kind: "payment",
          state: "succeeded",
          provider: "jeko",
          currency: "XOF",
          days: "7",
        })
      ).json(),
      second,
    );
    assert.deepEqual(
      (await (await ledger({ currency: "USD" })).json()).items,
      [],
    );
    assert.deepEqual(
      (await (await ledger({ id: paid.id })).json()).items,
      second.items,
    );
    assert(!JSON.stringify(second).includes("requestId"));
    process.env.PAYRAKO_CONSOLE_PRODUCTION = "";
    assert.equal((await read()).status, 409);
    assert.equal(posts, postsBefore);
  } finally {
    if (previous === undefined) delete process.env.PAYRAKO_CONSOLE_PRODUCTION;
    else process.env.PAYRAKO_CONSOLE_PRODUCTION = previous;
  }
});
test("a verified webhook ahead of POST cannot be downgraded by a pending reply", async () => {
  hookTenant = await merchant();
  await setup(hookTenant);
  mode = "firstHook";
  const item = await send(hookTenant);
  assert.equal(item.status, "confirmed");
  assert.equal(item.nextAction, undefined);
  mode = "pending";
});
test("outstanding attempts keep the store pinned, revocation erases keys and actions, suspension blocks activity", async () => {
  const t = await merchant();
  await setup(t);
  await send(t);
  const { ticket } = await discover(t, 1);
  assert.equal(
    (await request(t, config(ticket, alternate.id))).code,
    "live_pending",
  );
  await pool.query("UPDATE tenants SET suspended=true WHERE tenant=$1", [t]);
  assert.equal((await request(t, order())).code, "tenant_suspended");
  assert.deepEqual(
    await request(t, { action: "remove", password, version: 1 }),
    { ok: true },
  );
  const snap = await request(t);
  assert.equal(snap.binding, null);
  assert.equal(snap.collections[0].nextAction, undefined);
  assert.equal(
    (
      await pool.query(
        "SELECT ciphertext FROM live_provider_secrets WHERE tenant=$1",
        [t],
      )
    ).rows[0].ciphertext,
    null,
  );
  await pool.query("UPDATE tenants SET suspended=false WHERE tenant=$1", [t]);
  await setup(t, 2);
});
test("rewrap and restart preserve actions, mismatched GET cannot confirm, automatic lookup never charges", async () => {
  const t = await merchant();
  await setup(t);
  const item = await send(t);
  const count = posts;
  await app.close();
  assert.ok((await rotateLive(rotated)) > 0);
  assert.equal(await rotateLive(rotated), 0);
  await start(rotated.split(",")[0]);
  assert.equal((await request(t)).collections[0].nextAction.type, "redirect");
  const due = () =>
    pool.query("UPDATE live_collections SET check_after=now() WHERE id=$1", [
      item.id,
    ]);
  mode = "mismatch";
  await due();
  await runtime.reconcile();
  assert.equal((await request(t)).collections[0].status, "unknown");
  mode = "pending";
  await due();
  await runtime.reconcile();
  assert.equal((await request(t)).collections[0].status, "confirmed");
  assert.equal(posts, count);
});

test("manual recovery uses a matching request ID and never resubmits an uncertain order", async () => {
  const t = await merchant();
  await setup(t);
  mode = "timeout";
  const item = await send(t);
  const id = last.id;
  mode = "pending";
  const count = posts;
  const check = { action: "check", id: item.id };
  assert.equal((await request(t, check)).code, "live_request_id");
  await request(t, { ...check, requestId: randomUUID() });
  assert.equal((await request(t)).collections[0].requestId, null);
  await pool.query(
    "UPDATE live_collections SET check_after=now() WHERE id=$1",
    [item.id],
  );
  assert.deepEqual(await request(t, { ...check, requestId: id }), { ok: true });
  const settled = (await request(t)).collections[0];
  assert.equal(settled.status, "confirmed");
  assert.equal(settled.requestId, id);
  assert.equal(posts, count);
});

test("a protected account must present a fresh factor to bind a store and collect", async () => {
  const t = await merchant();
  const { ticket } = await discover(t);
  const codes = secrets.codes();
  const factor = secrets.seal(
    secrets.enroll("fixture@example.org").secret,
    "factor:" + person,
  );
  await pool.query("UPDATE people SET factor=$1, recovery=$2 WHERE id=$3", [
    factor,
    codes.map((x) => secrets.digest(x)),
    person,
  ]);
  const count = posts;
  assert.equal((await request(t, config(ticket))).code, "factor_required");
  assert.deepEqual(await request(t, { ...config(ticket), factor: codes[0] }), {
    ok: true,
  });
  const review = await request(t, order());
  assert.equal(
    (await request(t, confirm(review.ticket))).code,
    "factor_required",
  );
  assert.equal(
    (await request(t, { ...confirm(review.ticket), factor: codes[0] })).code,
    "invalid_factor",
  );
  assert.equal(posts, count);
  assert.deepEqual(
    await request(t, { ...confirm(review.ticket), factor: codes[1] }),
    { ok: true },
  );
  assert.equal(posts, count + 1);
});
function hostedClient(t, f) {
  const send = (command, auth) => request(t, command, auth, f.provider);
  const discover = (keys = f.keys, version = 0) =>
    send({ action: "discover", version, ...keys });
  const save = async (version = 0) => {
    const { ticket, stores } = await discover(f.keys, version);
    assert.deepEqual(
      stores.map((s) => s.id),
      [f.storeId],
    );
    const c = { ...config(ticket, f.storeId), webhookSecret: f.webhookSecret };
    if (f.provider === "adyen") delete c.errorUrl;
    assert.deepEqual(await send(c), { ok: true });
  };
  const prepare = (orderId = randomUUID(), currency = "EUR", version = 1) =>
    send({
      action: "prepare",
      amount: 129,
      method: "hosted",
      currency,
      version,
      orderId,
    });
  const collect = async (currency = "EUR") => {
    const review = await prepare(randomUUID(), currency);
    assert.equal(review.currency, currency);
    assert.equal(review.amount, 129);
    assert.deepEqual(await send(confirm(review.ticket)), { ok: true });
    return (await send()).collections[0];
  };
  const notify = async (event) =>
    (
      await fetch(base + "/hooks/live/" + t + "/" + f.provider, {
        method: "POST",
        ...event,
      })
    ).status;
  return { send, discover, save, prepare, collect, notify };
}
for (const f of hosted) {
  const stripe = f.provider === "stripe";
  test(
    f.provider +
      ": discovery is read-only, inputs are scoped and strict, rotation invalidates reviews",
    async () => {
      const t = await merchant(),
        other = await merchant();
      const { send, discover, save, prepare } = hostedClient(t, f);
      const n = f.calls.length;
      assert.equal((await send(undefined, viewer)).code, "forbidden");
      assert.equal(
        (
          await discover(
            stripe
              ? { apiKey: "sk_test_" + key() }
              : { ...f.keys, livePrefix: "https://example.org" },
          )
        ).code,
        "invalid_request",
      );
      assert.equal(
        (await discover({ ...f.keys, origin: "https://other.example" })).code,
        "invalid_request",
      );
      assert.equal(f.calls.length, n);
      f.state.denied = true;
      assert.equal((await discover()).code, "live_credentials");
      f.state.denied = false;
      await save();
      assert.deepEqual(await send({ action: "verify", version: 1, password }), {
        ok: true,
      });
      const draft = await prepare();
      assert.equal(
        (await hostedClient(other, f).send(confirm(draft.ticket))).code,
        "setup_expired",
      );
      assert.equal(
        (await prepare(randomUUID(), "XOF")).code,
        "invalid_request",
      );
      assert.equal(
        (await send({ ...order(), method: "hosted", currency: "EUR" })).code,
        "invalid_request",
      );
      assert.equal(
        (
          await send({
            action: "prepare",
            method: "hosted",
            currency: "USD",
            amount: 1001,
            orderId: "too-high",
            version: 1,
          })
        ).code,
        "invalid_request",
      );
      await save(1);
      assert.equal((await send(confirm(draft.ticket))).code, "stale_version");
      assert.ok(
        f.calls
          .slice(n)
          .every((path) =>
            path.endsWith(stripe ? "/account" : "/paymentMethods"),
          ),
      );
      assert.deepEqual(await send({ action: "remove", version: 2, password }), {
        ok: true,
      });
      assert.equal((await send()).binding, null);
    },
  );
  test(
    f.provider +
      ": encrypted checkout, raw signed notification, verified lookup and replay",
    async () => {
      const t = await merchant();
      const { send, save, collect, notify } = hostedClient(t, f);
      await save();
      const item = await collect("USD");
      assert.equal(item.status, "pending");
      assert.equal(item.currency, "USD");
      assert.equal(item.requestId, f.state.last.id);
      assert.equal(item.nextAction.url, f.state.last.url);
      const raw = JSON.stringify(
        (
          await pool.query(
            "select s.*, c.next_action,c.request_id,c.hosted_reference from live_provider_secrets s join live_collections c using(tenant,provider) where s.tenant=$1",
            [t],
          )
        ).rows,
      );
      for (const secret of [
        f.keys.apiKey,
        f.webhookSecret,
        item.nextAction.url,
        item.requestId,
      ])
        assert.ok(!raw.includes(secret));
      f.paid();
      const event = f.notification();
      assert.equal(
        await notify({
          ...event,
          body: event.body.replace("129", "130").replace('"USD"', '"EUR"'),
        }),
        401,
      );
      assert.equal(await notify(event), 200);
      assert.equal((await send()).collections[0].status, "pending");
      await runtime.reconcile();
      const settled = (await send()).collections[0];
      assert.equal(settled.status, "confirmed");
      assert.equal(settled.nextAction, undefined);
      const n = f.calls.length;
      assert.equal(await notify(event), 200);
      await runtime.reconcile();
      assert.equal(f.calls.length, n);
      assert.equal(
        (
          await pool.query(
            "SELECT count(*)::int AS n FROM credential_events WHERE tenant=$1 AND action='live.confirmed'",
            [t],
          )
        ).rows[0].n,
        1,
      );
    },
  );
  test(
    f.provider +
      ": untrusted redirect hidden, lost reply recovered only with matching proof",
    async () => {
      const t = await merchant();
      const { send, save, collect } = hostedClient(t, f);
      await save();
      f.state.unsafe = true;
      const first = await collect();
      assert.equal(first.nextAction, undefined);
      assert.equal(first.status, "pending");
      f.state.unsafe = false;
      f.state.timeout = true;
      const missing = await collect();
      f.state.timeout = false;
      assert.equal(missing.status, "unknown");
      const n = f.sessions.size;
      const check = (requestId) =>
        send({ action: "check", id: missing.id, requestId });
      assert.equal((await check("../secrets")).code, "invalid_request");
      await check(first.requestId);
      assert.equal((await send()).collections[0].requestId, null);
      const row = f.state.last;
      f.paid();
      const due = () =>
        pool.query(
          "UPDATE live_collections SET check_after=now() WHERE id=$1",
          [missing.id],
        );
      if (stripe) row.livemode = false;
      else row.amount.value++;
      await due();
      await check(row.id);
      assert.equal((await send()).collections[0].status, "unknown");
      if (stripe) row.livemode = true;
      else row.amount.value--;
      await due();
      await check(row.id);
      assert.equal((await send()).collections[0].status, "confirmed");
      assert.equal(f.sessions.size, n);
    },
  );
}
test("one merchant order is exclusive across live PSPs, tickets and keys stay scoped", async () => {
  const t = await merchant();
  const a = hostedClient(t, hosted[0]),
    b = hostedClient(t, hosted[1]);
  await a.save();
  await b.save();
  const orderId = randomUUID();
  const first = await a.prepare(orderId),
    second = await b.prepare(orderId);
  assert.equal((await b.send(confirm(first.ticket))).code, "setup_expired");
  const count = () => hosted[0].sessions.size + hosted[1].sessions.size;
  const n = count();
  const outcomes = await Promise.all([
    a.send(confirm(first.ticket)),
    b.send(confirm(second.ticket)),
  ]);
  assert.equal(outcomes.filter((r) => r.ok).length, 1);
  assert.equal(outcomes.filter((r) => r.code === "live_duplicate").length, 1);
  assert.equal(count(), n + 1);
});
test("late signed hints survive rotation without promoting unsigned link IDs or resending", async () => {
  const f = hosted[1],
    t = await merchant();
  const { save, send, collect, notify } = hostedClient(t, f);
  await save();
  const active = await collect();
  f.state.timeout = true;
  const item = await collect();
  f.state.timeout = false;
  f.paid();
  const n = f.sessions.size;
  const id = f.state.last.id;
  const event = f.notification();
  // The extra field is not signed, the secondary lookup must detect the other order.
  assert.equal(
    await notify({ ...event, body: event.body.replace(id, active.requestId) }),
    200,
  );
  await runtime.reconcile();
  const mismatch = (await send()).collections[0];
  assert.equal(mismatch.requestId, null);
  assert.equal(mismatch.status, "unknown");
  await pool.query(
    "UPDATE live_collections SET created_at=now()-interval '26 hours' WHERE id=$1",
    [item.id],
  );
  assert.equal(await notify(f.notification()), 200);
  const next = "three:" + key();
  await app.close();
  assert.ok((await rotateLive(next + "," + rotated)) > 0);
  assert.equal(await rotateLive(next), 0);
  await start(next);
  assert.equal(
    (await send()).collections.find((c) => c.id === active.id).nextAction.url,
    active.nextAction.url,
  );
  await runtime.reconcile();
  const result = (await send()).collections.find((c) => c.id === item.id);
  assert.equal(result.status, "confirmed");
  assert.equal(result.requestId, id);
  assert.equal(f.sessions.size, n);
});
test("unpaid sessions never confirm, asynchronous failure and expiration remove links", async () => {
  for (const f of hosted) {
    const t = await merchant();
    const { save, send, collect } = hostedClient(t, f);
    await save();
    const item = await collect();
    const row = f.state.last;
    const refresh = async () => {
      await pool.query(
        "UPDATE live_collections SET check_after=now() WHERE id=$1",
        [item.id],
      );
      await send({ action: "check", id: item.id });
      return (await send()).collections[0];
    };
    if (f.provider === "stripe") {
      row.status = "complete";
      row.payment_intent = { status: "processing" };
    } else row.status = "paymentPending";
    const pending = await refresh();
    assert.equal(pending.status, "pending");
    assert.equal(pending.nextAction, undefined);
    if (f.provider === "stripe")
      row.payment_intent = {
        status: "requires_payment_method",
        last_payment_error: {},
      };
    else row.status = "expired";
    const failure = await refresh();
    assert.equal(failure.status, "declined");
    assert.equal(failure.nextAction, undefined);
  }
});

test("008 through 014 preserve the verified Jèko binding, pending request and sealed operator link from 007", async () => {
  const tenant = await merchant();
  await setup(tenant);
  const collection = await send(tenant);
  assert.equal(collection.status, "pending");
  assert.ok(collection.requestId && collection.nextAction);
  const db = await pool.connect();
  const migration = (file) =>
    readFileSync(new URL("../migrations/" + file, import.meta.url), "utf8");
  const legacy = schema + "_legacy";
  try {
    await db.query("BEGIN");
    await db.query("CREATE SCHEMA " + legacy);
    await db.query("SET LOCAL search_path TO " + legacy + ", " + schema);
    await db.query(migration("007.sql"));
    // Populate the original UUID columns from a synthetic direct collection.
    for (const table of ["live_provider_secrets", "live_collections"]) {
      const copy = await db.query(
        `INSERT INTO ${table}
          SELECT (jsonb_populate_record(NULL::${table}, to_jsonb(source))).*
          FROM ${schema}.${table} source WHERE tenant=$1`,
        [tenant],
      );
      assert.equal(copy.rowCount, 1);
    }
    await db.query(migration("008.sql"));
    await db.query(migration("009.sql"));
    await db.query(migration("010.sql"));
    await db.query(migration("011.sql"));
    await db.query(migration("012.sql"));
    await db.query(migration("013.sql"));
    await db.query(migration("014.sql"));
    assert.equal(
      (await db.query("SELECT 1 FROM settlement_pairs")).rowCount,
      0,
    );
    assert.equal((await db.query("SELECT 1 FROM live_deliveries")).rowCount, 0);
    assert.equal(
      (await db.query("SELECT 1 FROM live_destinations")).rowCount,
      0,
    );
    const result = await db.query(
      `SELECT s.store_id,c.request_id,c.currency,c.status,c.hosted_reference,
          s.ciphertext=original.ciphertext AS same_secret,
          c.next_action=previous.next_action AS same_link
       FROM live_provider_secrets s JOIN live_collections c USING(tenant, provider, store_id)
       JOIN ${schema}.live_provider_secrets original USING(tenant, provider)
       JOIN ${schema}.live_collections previous ON previous.id=c.id`,
    );
    assert.deepEqual(result.rows, [
      {
        store_id: shop.id,
        request_id: collection.requestId,
        currency: "XOF",
        status: "pending",
        hosted_reference: null,
        same_secret: true,
        same_link: true,
      },
    ]);
  } finally {
    await db.query("ROLLBACK");
    db.release();
  }
});
const defaultPolicy = {
  enabled: true,
  order: ["stripe", "adyen"],
  fallback: true,
  strategy: "priority",
  overrides: [],
};
const routeOrder = () => ({
  orderId: randomUUID(),
  amount: 199,
  currency: "EUR",
});
const routeRequest = (t, command, auth) => request(t, command, auth, "routing");
const calls = () => hosted.map((f) => f.calls.length);
const links = () => hosted.reduce((n, f) => n + f.sessions.size, 0);
async function routed(context, policy = defaultPolicy) {
  const tenant = await merchant();
  context.after(() => {
    for (const { state } of hosted)
      for (const key of ["probeDown", "timeout", "postFailure", "onProbe"])
        delete state[key];
  });
  for (const f of hosted) await hostedClient(tenant, f).save();
  const api = (cmd, auth) => routeRequest(tenant, cmd, auth);
  const publish = (policy, version = 0) =>
    api({ action: "publish", policy, version, password });
  const prepare = (order = routeOrder(), version = 1) =>
    api({ action: "prepare", order, version });
  if (policy) assert.deepEqual(await publish(policy), { ok: true });
  return { api, publish, prepare, tenant };
}

test("routing is opt-in, manager-only, validated and isolated from test keys and other merchants", async (context) => {
  const { api, prepare, publish } = await routed(context, null);
  const initial = await api();
  assert.equal(initial.version, 0);
  assert.equal(initial.policy.enabled, false);
  assert.deepEqual(
    initial.rails.map((r) => r.provider),
    defaultPolicy.order,
  );
  assert.equal((await api(undefined, viewer)).code, "forbidden");
  assert.equal((await api(undefined, "prk_test_fake")).code, "unauthorized");
  assert.equal((await prepare(routeOrder(), 0)).code, "routing_disabled");
  assert.equal(
    (await publish({ ...defaultPolicy, order: ["jeko"] })).code,
    "unknown_connector",
  );
  assert.equal(
    (await publish({ ...defaultPolicy, order: ["stripe", "stripe"] })).code,
    "duplicate_provider",
  );
  assert.equal(
    (
      await publish({
        ...defaultPolicy,
        strategy: "weighted",
        weights: { stripe: 70, adyen: 40 },
      })
    ).code,
    "invalid_weights",
  );
  const before = calls();
  const policy = {
    ...defaultPolicy,
    strategy: "weighted",
    weights: { stripe: 70, adyen: 30 },
  };
  const order = routeOrder();
  const { decision } = await api({ action: "preview", order, policy });
  assert.equal(
    decision.candidates[0].provider,
    decision.bucket < 70 ? "stripe" : "adyen",
  );
  assert.equal(
    (
      await api({
        action: "preview",
        order: { ...order, phone: "+123" },
        policy,
      })
    ).code,
    "invalid_request",
  );
  assert.deepEqual(await publish(policy), { ok: true });
  assert.equal((await publish(defaultPolicy)).code, "stale_version");
  assert.equal(
    (await prepare({ ...order, currency: "XOF" })).code,
    "invalid_request",
  );
  assert.equal(
    (await prepare({ ...order, amount: 1001 })).code,
    "no_eligible_provider",
  );
  const review = await prepare(order);
  assert.deepEqual(review.decision, decision);
  assert.equal(
    (await api(confirm(review.ticket), other)).code,
    "setup_expired",
  );
  const otherTenant = await merchant();
  assert.equal(
    (await routeRequest(otherTenant, confirm(review.ticket))).code,
    "setup_expired",
  );
  assert.equal((await routeRequest(otherTenant)).runs.length, 0);
  assert.equal(
    (await api({ ...confirm(review.ticket), consent: false })).code,
    "invalid_request",
  );
  assert.equal(
    (await api({ ...confirm(review.ticket), provider: "stripe" })).code,
    "invalid_request",
  );
  assert.deepEqual(calls(), before);
});

for (const [i, primary] of hosted.entries()) {
  const secondary = hosted[1 - i];
  test(
    "routing: " +
      primary.provider +
      " technical preflight failure switches once, replay is inert and receipts stay pinned",
    async (context) => {
      const { api, prepare, tenant } = await routed(context, {
        ...defaultPolicy,
        overrides: [{ currency: "USD", first: primary.provider }],
      });
      const order = { ...routeOrder(), currency: "USD" };
      const review = await prepare(order);
      assert.equal(review.decision.reason, "currency_override");
      const before = links();
      primary.state.probeDown = i ? 429 : 503;
      const attempts = await Promise.all([
        api(confirm(review.ticket)),
        api(confirm(review.ticket)),
      ]);
      assert.deepEqual(attempts, [{ ok: true }, { ok: true }]);
      assert.equal(links(), before + 1);
      const state = await api();
      const [run] = state.runs;
      assert.deepEqual(
        run.probes.map((p) => p.code),
        [i ? "throttled" : "unavailable", "ready"],
      );
      assert.equal(run.provider, secondary.provider);
      assert.equal(run.status, "pending");
      assert.equal(run.id, review.ticket);
      assert.equal(
        JSON.stringify(state).includes(secondary.state.last.id),
        false,
      );
      assert.equal((await prepare(order)).code, "live_duplicate");
      const backup = hostedClient(tenant, secondary);
      const [item] = (await backup.send()).collections;
      assert.equal(item.id, run.id);
      assert.ok(item.nextAction.url);
      secondary.paid();
      assert.equal(await backup.notify(secondary.notification()), 200);
      await runtime.reconcile();
      assert.equal((await api()).runs[0].status, "confirmed");
      assert.equal(links(), before + 1);
    },
  );
}
test("routing never switches after POST, including unknown, 5xx and rejection", async (context) => {
  const { api, prepare } = await routed(context);
  const b = hosted[1].calls.length;
  for (const outcome of [401, 503, "timeout"]) {
    const order = routeOrder();
    const review = await prepare(order);
    if (outcome === "timeout") hosted[0].state.timeout = true;
    else hosted[0].state.postFailure = outcome;
    assert.deepEqual(await api(confirm(review.ticket)), { ok: true });
    const [run] = (await api()).runs;
    assert.equal(run.status, outcome === 401 ? "rejected" : "unknown");
    assert.deepEqual(await api(confirm(review.ticket)), { ok: true });
    assert.equal((await prepare(order)).code, "live_duplicate");
    assert.equal(hosted[1].calls.length, b);
    delete hosted[0].state.postFailure;
    // A third independent order after the cooldown exercises a real lost reply.
    await pool.query(
      "UPDATE live_route_probes SET created_at=now()-interval '2 minutes' WHERE run_id=$1",
      [review.ticket],
    );
  }
});

test("no fallback leaves orders uncharged and retryable, consecutive failures open a temporary circuit", async (context) => {
  const { api, prepare, publish, tenant } = await routed(context, {
    ...defaultPolicy,
    fallback: false,
  });
  const n = links(),
    order = routeOrder();
  hosted[0].state.probeDown = 503;
  for (let i = 0; i < 2; i++) {
    const review = await prepare(order);
    assert.equal(review.decision.candidates.length, 1);
    assert.deepEqual(await api(confirm(review.ticket)), { ok: true });
    assert.equal((await api()).runs[0].state, "unavailable");
  }
  assert.equal(links(), n);
  assert.equal((await prepare(order)).code, "no_eligible_provider");
  assert.ok((await api()).rails[0].cooldownUntil);
  await publish(defaultPolicy, 1);
  const next = await prepare(order, 2);
  assert.equal(next.decision.candidates[0].provider, "adyen");
  assert.equal(next.decision.exclusions[0].reason, "cooldown");
  await pool.query(
    "UPDATE live_route_probes SET created_at=now()-interval '2 minutes' WHERE tenant=$1",
    [tenant],
  );
  assert.equal(
    (await prepare(order, 2)).decision.candidates[0].provider,
    "stripe",
  );
  await hostedClient(tenant, hosted[1]).save(1);
  assert.equal((await api(confirm(next.ticket))).code, "stale_version");
  assert.equal(links(), n);
});

test("revise during a probe, manual race and expired review cannot trigger financial writes", async (context) => {
  const { api, prepare, publish, tenant } = await routed(context);
  const n = links(),
    order = routeOrder();
  const manual = hostedClient(tenant, hosted[1]);
  const legacy = await manual.prepare(order.orderId);
  const review = await prepare(order);
  let racing, change;
  hosted[0].state.onProbe = async () => {
    racing = await manual.send(confirm(legacy.ticket));
    change = await publish({ ...defaultPolicy, enabled: false }, 1);
  };
  assert.equal((await api(confirm(review.ticket))).code, "stale_version");
  assert.equal(racing.code, "live_duplicate");
  assert.deepEqual(change, { ok: true });
  const state = await api();
  assert.equal(state.runs[0].state, "stopped");
  assert.equal(state.revisions.length, 2);
  assert.equal(links(), n);
  assert.deepEqual(await manual.send(confirm(legacy.ticket)), { ok: true });
  assert.equal(links(), n + 1);
});

test("protected merchants require fresh factors for route publication and collection", async (context) => {
  const { api, prepare } = await routed(context, null);
  const codes = secrets.codes();
  const factor = secrets.seal(
    secrets.enroll("fixture@example.org").secret,
    "factor:" + person,
  );
  await pool.query("UPDATE people SET factor=$1,recovery=$2 WHERE id=$3", [
    factor,
    codes.map((x) => secrets.digest(x)),
    person,
  ]);
  const cmd = {
    action: "publish",
    policy: defaultPolicy,
    version: 0,
    password,
  };
  assert.equal((await api(cmd)).code, "factor_required");
  assert.deepEqual(await api({ ...cmd, factor: codes[0] }), { ok: true });
  const review = await prepare();
  assert.equal((await api(confirm(review.ticket))).code, "factor_required");
  assert.equal(
    (await api({ ...confirm(review.ticket), factor: codes[0] })).code,
    "invalid_factor",
  );
  assert.deepEqual(await api({ ...confirm(review.ticket), factor: codes[1] }), {
    ok: true,
  });
});
test("adaptive routing learns across orders without sending extra probes and resets on credential rotation", async (context) => {
  const { api, prepare, tenant } = await routed(context, {
    ...defaultPolicy,
    strategy: "adaptive",
  });
  const before = calls();
  for (let n = 0; n < 6; n++) {
    const review = await prepare();
    assert.equal(review.decision.reason, "calibration");
    assert.equal(
      review.decision.candidates[0].provider,
      hosted[n % 2].provider,
    );
    assert.deepEqual(await api(confirm(review.ticket)), { ok: true });
  }
  assert.deepEqual(
    calls().map((value, i) => value - before[i]),
    [6, 6],
  );
  const next = await prepare();
  assert.equal(next.decision.reason, "adaptive");
  assert.equal(next.decision.candidates[0].observations.samples, 3);
  const history = (await api()).runs;
  assert.equal(history[5].decision.candidates[0].observations.samples, 0);
  await hostedClient(tenant, hosted[1]).save(1);
  const rotated = await prepare();
  assert.equal(rotated.decision.reason, "calibration");
  assert.equal(rotated.decision.candidates[0].provider, "adyen");
  assert.equal(rotated.decision.candidates[0].observations.samples, 0);
});
test("access denial stops routing and technical exhaustion never consumes the order", async (context) => {
  const { api, prepare } = await routed(context);
  const order = routeOrder();
  const n = links(),
    backup = hosted[1].calls.length;
  hosted[0].state.probeDown = 403;
  await api(confirm((await prepare(order)).ticket));
  assert.equal(hosted[1].calls.length, backup);
  assert.equal((await api()).runs[0].probes[0].code, "credentials");
  hosted[0].state.probeDown = 503;
  hosted[1].state.probeDown = 429;
  await api(confirm((await prepare(order)).ticket));
  const [run] = (await api()).runs;
  assert.deepEqual(
    run.probes.map((p) => p.code),
    ["unavailable", "throttled"],
  );
  assert.equal(run.state, "unavailable");
  assert.equal(links(), n);
  delete hosted[1].state.probeDown;
  await api(confirm((await prepare(order)).ticket));
  assert.equal((await api()).runs[0].provider, "adyen");
  assert.equal(links(), n + 1);
});
test("suspending a merchant or expiring an in-flight claim aborts dispatch before charge", async (context) => {
  const { api, prepare, tenant } = await routed(context);
  const n = links(),
    order = routeOrder();
  const review = await prepare(order);
  hosted[0].state.onProbe = () =>
    pool.query(
      "UPDATE live_route_runs SET created_at=now()-interval '1 minute' WHERE tenant=$1 AND id=$2",
      [tenant, review.ticket],
    );
  assert.equal((await api(confirm(review.ticket))).code, "stale_operation");
  const fresh = await prepare(order);
  hosted[0].state.onProbe = () =>
    pool.query("UPDATE tenants SET suspended=true WHERE tenant=$1", [tenant]);
  assert.equal((await api(confirm(fresh.ticket))).code, "tenant_suspended");
  assert.equal((await prepare(order)).code, "tenant_suspended");
  assert.ok((await api()).runs.every((run) => run.state === "stopped"));
  assert.equal(links(), n);
});
const monitor = (tenant, cmd, auth) => request(tenant, cmd, auth, "monitor");
const history = (tenant, section, extra = {}) =>
  monitor(tenant, {
    action: "history",
    section,
    page: 0,
    open: false,
    ...extra,
  });
const destination = (version = 0) => ({
  action: "destination",
  version,
  password,
  url: "https://checkout.example.org/private-path",
});
const verifyDestination = { action: "test", version: 1 };
async function activate(t) {
  const { secret } = await monitor(t, destination());
  assert.match(secret, /^whsec_/);
  assert.deepEqual(await monitor(t, verifyDestination), { ok: true });
  return secret;
}
test("live monitor scopes, signed discrepancies, review audit and late proof", async () => {
  const t = await merchant(),
    b = await merchant();
  await setup(t);
  assert.equal((await monitor(t, undefined, viewer)).code, "forbidden");
  const payment = await send(t);
  const count = posts;
  assert.equal(await webhook(last, t, 900, key()), 401);
  assert.equal((await history(t, "receipts")).receipts.length, 0);
  assert.equal(await webhook(last, t, 900), 409);
  const snap = await history(t, "receipts", { open: true });
  assert.equal(snap.summary.issues, 1);
  assert.equal(snap.receipts[0].outcome, "conflict");
  assert.equal(snap.receipts[0].discrepancy, "amount");
  assert.equal(snap.receipts[0].reportedAmount, 9);
  assert.equal(snap.receipts[0].expectedAmount, 100);
  assert.equal(snap.receipts[0].orderId, payment.orderId);
  assert.equal((await monitor(t)).payments[0].status, "pending");
  const ack = { action: "review", id: snap.receipts[0].id };
  assert.equal((await monitor(b, ack)).code, "stale_version");
  assert.deepEqual(await monitor(t, ack), { ok: true });
  assert.equal((await monitor(t, ack)).code, "stale_version");
  assert.equal((await monitor(t)).summary.issues, 0);
  assert.equal(
    (
      await pool.query("SELECT reviewed_by FROM live_receipts WHERE id=$1", [
        ack.id,
      ])
    ).rows[0].reviewed_by,
    person,
  );
  assert.equal(await webhook(last, t), 200);
  assert.equal((await monitor(t)).payments[0].status, "confirmed");
  assert.equal((await history(t, "deliveries")).deliveries.length, 0);
  assert.equal(posts, count);
});
for (const f of hosted)
  test(
    f.provider +
      " live inbox A/B/A survives restart and concurrent reconciliation",
    async () => {
      const t = await merchant();
      const { save, collect, notify } = hostedClient(t, f);
      await save();
      const item = await collect("USD");
      f.paid();
      const a = f.notification(),
        b = f.notification();
      assert.deepEqual(
        await Promise.all([notify(a), notify(b), notify(a)]),
        [200, 200, 200],
      );
      const s = await history(t, "receipts", {
        provider: f.provider,
        orderId: item.orderId,
      });
      assert.equal(s.receipts.length, 2);
      assert.ok(s.receipts.every((r) => r.outcome === "scheduled"));
      assert.equal(
        s.receipts.reduce((n, r) => n + r.duplicates, 0),
        1,
      );
      assert.equal(
        (await history(t, "receipts", { provider: "jeko" })).receipts.length,
        0,
      );
      assert.equal((await monitor(t)).payments[0].status, "pending");
      await app.close();
      await start(activeKeys);
      await Promise.all([runtime.reconcile(), runtime.reconcile()]);
      const logs = (await history(t, "checks")).checks;
      assert.equal(logs.length, 1);
      assert.equal(logs[0].source, "webhook");
      assert.equal(logs[0].outcome, "confirmed");
      assert.equal(await notify(a), 200);
      await runtime.reconcile();
      assert.equal((await history(t, "checks")).checks.length, 1);
      const data = await monitor(t);
      assert.equal(data.payments[0].state, "closed");
      assert.equal(data.summary.pending, 0);
      assert.ok(!JSON.stringify([data, s, logs]).includes(item.requestId));
    },
  );
test("live check recovers orphaned lease, backs off and polls without webhook", async () => {
  const t = await merchant();
  await setup(t);
  const item = await send(t);
  const n = posts;
  await pool.query(
    "UPDATE live_collections SET check_after=now(),lookup_token=gen_random_uuid(),lookup_until=now()+interval '1 minute' WHERE tenant=$1",
    [t],
  );
  await runtime.reconcile();
  assert.equal((await monitor(t)).payments[0].state, "checking");
  await pool.query(
    "UPDATE live_collections SET lookup_until=now()-interval '1 minute' WHERE tenant=$1",
    [t],
  );
  mode = "mismatch";
  await runtime.reconcile();
  assert.equal((await monitor(t)).payments[0].failures, 1);
  await pool.query(
    "UPDATE live_collections SET check_after=now() WHERE tenant=$1",
    [t],
  );
  await runtime.reconcile();
  const pending = (await monitor(t)).payments[0];
  assert.equal(pending.failures, 2);
  assert.ok(Date.parse(pending.checkAfter) - Date.now() > 110000);
  mode = "pending";
  await pool.query(
    "UPDATE live_collections SET check_after=now(),created_at=now()-interval '25 hours' WHERE tenant=$1",
    [t],
  );
  await runtime.reconcile();
  assert.equal((await monitor(t)).payments[0].state, "expired");
  assert.deepEqual(await request(t, { action: "check", id: item.id }), {
    ok: true,
  });
  assert.equal((await history(t, "checks")).checks[0].source, "manual");
  assert.equal((await monitor(t)).payments[0].status, "confirmed");
  assert.equal(posts, n);
});
test("destination control, key rotation, at-least-once outbox, bounded retries and isolated replay", async () => {
  const t = await merchant(),
    b = await merchant();
  await setup(t);
  assert.equal(
    (await monitor(t, { ...destination(), url: "http://127.0.0.1" })).code,
    "invalid_request",
  );
  assert.equal(
    (await monitor(t, { ...destination(), password: key() })).code,
    "invalid_credentials",
  );
  assert.equal((await monitor(t, destination(), viewer)).code, "forbidden");
  const { secret } = await monitor(t, destination());
  assert.match(secret, /^whsec_/);
  assert.equal((await monitor(t, destination())).code, "stale_version");
  modeDelivery = "ack";
  assert.equal(
    (await monitor(t, verifyDestination)).code,
    "webhook_test_failed",
  );
  assert.equal((await monitor(t)).destination.verifiedAt, null);
  const item = await send(t);
  assert.equal((await monitor(t)).summary.queued, 0);
  modeDelivery = "ok";
  assert.deepEqual(await monitor(t, verifyDestination), { ok: true });
  const snap = await monitor(t);
  assert.ok(snap.destination.verifiedAt);
  const encrypted = JSON.stringify([
    snap,
    (await pool.query("SELECT * FROM live_destinations WHERE tenant=$1", [t]))
      .rows,
  ]);
  for (const value of [secret, "private-path", item.nextAction.url])
    assert.ok(!encrypted.includes(value));
  const n = posts;
  assert.equal(await webhook(last, t), 200);
  assert.equal(await webhook(last, t), 200);
  assert.equal((await monitor(t)).summary.queued, 1);
  const next = "four:" + key();
  await app.close();
  await rotateLive(next + "," + activeKeys);
  assert.equal(await rotateLive(next), 0);
  await start(next);
  modeDelivery = "fail";
  for (let i = 0; i < 6; i++) {
    await pool.query(
      "UPDATE live_deliveries SET due_at=now() WHERE tenant=$1 AND state='queued'",
      [t],
    );
    await Promise.all([runtime.deliver(), runtime.deliver()]);
  }
  const failed = await history(t, "deliveries", { open: true });
  assert.equal(failed.summary.dead, 1);
  assert.equal(failed.deliveries.length, 1);
  const job = failed.deliveries[0];
  assert.equal(job.tries, 6);
  assert.equal(job.responseCode, 503);
  assert.equal(job.event, "payment.confirmed");
  const replay = { action: "replay", id: job.id, version: 1, password };
  modeDelivery = "ok";
  await activate(b);
  assert.equal((await monitor(b, replay)).code, "not_replayable");
  assert.deepEqual(await monitor(t, replay), { ok: true });
  assert.equal((await monitor(t, replay)).code, "not_replayable");
  modeDelivery = "ok";
  await runtime.deliver();
  const copies = shipments.filter((s) => s.event.id === job.id);
  assert.equal(copies.length, 7);
  assert.equal(new Set(copies.map((s) => s.body)).size, 1);
  const { headers, body, event } = copies[0];
  assert.equal(event.data.status, "confirmed");
  assert.equal(event.data.id, item.id);
  assert.equal(event.data.revision, 2);
  assert.ok(!body.includes(item.requestId) && !body.includes(secret));
  const signature = createHmac("sha256", Buffer.from(secret.slice(6), "base64"))
    .update(job.id + "." + headers["webhook-timestamp"] + "." + body)
    .digest("base64");
  assert.equal(headers["webhook-signature"], "v1," + signature);
  assert.equal(
    (await history(t, "deliveries")).deliveries[0].state,
    "delivered",
  );
  assert.equal((await monitor(t, replay)).code, "not_replayable");
  assert.equal(posts, n);
});
test("destination replacement and revocation cancel old revisions without sending to new host", async () => {
  const t = await merchant();
  await setup(t);
  const first = await activate(t);
  await send(t);
  const { secret } = await monitor(t, destination(1));
  assert.notEqual(secret, first);
  assert.deepEqual((await monitor(t)).destination, {
    version: 2,
    host: "checkout.example.org",
    verifiedAt: null,
  });
  assert.equal(
    (await history(t, "deliveries")).deliveries[0].state,
    "cancelled",
  );
  assert.equal((await monitor(t, verifyDestination)).code, "stale_version");
  await monitor(t, { action: "test", version: 2 });
  await runtime.deliver();
  assert.equal(
    shipments.filter((s) => s.event.tenant === t && s.event.data).length,
    0,
  );
  assert.deepEqual(
    await monitor(t, { action: "disconnect", version: 2, password }),
    { ok: true },
  );
  assert.equal(
    (
      await pool.query(
        "SELECT envelope FROM live_destinations WHERE tenant=$1",
        [t],
      )
    ).rows[0].envelope,
    null,
  );
});
test("the receipt, final status and delivery commit together or remain retryable", async () => {
  const t = await merchant();
  await setup(t);
  await activate(t);
  const payment = await send(t);
  const n = posts;
  await pool.query(
    "ALTER TABLE live_deliveries ADD CONSTRAINT test_failure CHECK (event<>'payment.confirmed') NOT VALID",
  );
  try {
    assert.equal(await webhook(last, t), 500);
    assert.equal((await history(t, "receipts")).receipts.length, 0);
    assert.equal((await monitor(t)).payments[0].status, "pending");
  } finally {
    await pool.query(
      "ALTER TABLE live_deliveries DROP CONSTRAINT test_failure",
    );
  }
  assert.equal(await webhook(last, t), 200);
  assert.equal((await monitor(t)).payments[0].status, "confirmed");
  await pool.query("UPDATE tenants SET suspended=true WHERE tenant=$1", [t]);
  await runtime.deliver();
  assert.equal((await monitor(t)).summary.queued, 2);
  const queued = await history(t, "deliveries", { queued: true });
  assert.equal(queued.deliveries.length, 2);
  await pool.query("UPDATE tenants SET suspended=false WHERE tenant=$1", [t]);
  await runtime.deliver();
  const messages = shipments
    .filter((s) => s.event.data?.id === payment.id)
    .map((s) => s.event.data)
    .sort((a, b) => a.revision - b.revision);
  assert.deepEqual(
    messages.map((m) => [m.revision, m.status]),
    [
      [1, "pending"],
      [2, "confirmed"],
    ],
  );
  assert.equal(posts, n);
});
test("an authenticated event with a mismatched amount never wakes a hosted order", async () => {
  const t = await merchant(),
    f = hosted[0];
  const { save, collect, notify } = hostedClient(t, f);
  await save();
  const item = await collect();
  f.paid();
  const notice = f.notification({ ...f.state.last, amount_total: 999 });
  assert.equal(await notify(notice), 200);
  assert.equal(await notify(notice), 200);
  const r = await history(t, "receipts", { open: true });
  assert.equal(r.receipts[0].duplicates, 1);
  assert.equal(r.receipts[0].discrepancy, "amount");
  await runtime.reconcile();
  assert.equal((await history(t, "checks")).checks.length, 0);
  assert.equal((await monitor(t)).payments[0].status, "pending");
  assert.equal(await notify(f.notification()), 200);
  await runtime.reconcile();
  assert.equal((await monitor(t)).payments[0].status, "confirmed");
  assert.equal(item.currency, "EUR");
});
test("history pages and open discrepancies are scoped to a single merchant", async () => {
  const t = await merchant(),
    b = await merchant();
  await setup(t);
  await setup(b);
  await send(t);
  const row = last;
  for (let i = 1; i <= 26; i++)
    assert.equal(await webhook(row, t, i * 100), 409);
  const page = await history(t, "receipts", { open: true });
  assert.equal(page.more, true);
  assert.equal(page.summary.issues, 26);
  assert.equal(page.receipts.length, 25);
  const end = await history(t, "receipts", { page: 1, open: true });
  assert.equal(end.more, false);
  assert.equal(end.receipts.length, 1);
  assert.ok(!page.receipts.some((r) => r.id === end.receipts[0].id));
  assert.equal((await monitor(b)).summary.issues, 0);
});
const statementApi = (t, c, auth) => request(t, c, auth, "settlements");
const bankHeader = "entry_id,booked_on,currency,amount,reference\n";
const standardHeader =
  "payout_id,paid_on,currency,transfer_reference,paid_amount,line_id,kind,payment_reference,gross,fee,net\n";
const bankReport = (t, section = "payouts", extra = {}) =>
  statementApi(t, {
    action: "history",
    month: "2026-12",
    currency: "XOF",
    page: 0,
    section,
    ...extra,
  });
const payoutFile = (item, ref = "TR100") => ({
  source: "standard",
  provider: "jeko",
  store: shop.id,
  csv:
    standardHeader +
    "PO1,2026-12-28,XOF," +
    ref +
    ",98,line1,payment," +
    item.reference +
    ",100,2,98",
});
const bankFile = (ref = "TR100", amount = 98) => ({
  source: "bank",
  csv: bankHeader + "CR1,2026-12-29,XOF," + amount + "," + ref,
});
const tariff = {
  provider: "jeko",
  store: shop.id,
  effective: "2026-12-01",
  currency: "XOF",
  bps: 150,
  fixed: 0,
};
const rateCommand = (rate = tariff) => ({ action: "rate", rate, password });
async function importCSV(t, file) {
  const view = await statementApi(t, { action: "preview", file });
  assert.equal(view.kind, "preview", view.code);
  const reply = await statementApi(t, {
    action: "import",
    file,
    digest: view.digest,
    password,
  });
  assert.equal(reply.kind, "saved", reply.code);
  return reply.id;
}
test("settlements match three independent sources, refresh after a late receipt, preserve collection state and audit", async () => {
  const t = await merchant();
  await setup(t);
  const item = await send(t);
  const before = posts;
  await importCSV(t, bankFile());
  await importCSV(t, payoutFile(item));
  const first = await bankReport(t);
  assert.equal(first.payouts[0].status, "review");
  assert.deepEqual(first.payouts[0].issues, ["not_confirmed", "missing_rate"]);
  assert.equal((await request(t)).collections[0].status, "pending");
  assert.equal(await webhook(last, t), 200);
  assert.deepEqual(await statementApi(t, rateCommand()), { kind: "ok" });
  const report = await bankReport(t);
  assert.equal(report.payouts[0].status, "matched");
  assert.deepEqual(report.totals, {
    gross: 100,
    fees: 2,
    adjustments: 0,
    net: 98,
    declared: 98,
    received: 98,
    count: 1,
    paired: 1,
  });
  const detail = await statementApi(t, {
    action: "detail",
    id: report.payouts[0].id,
  });
  assert.equal(detail.lines[0].payment.orderId, item.orderId);
  assert.equal(detail.lines[0].expected, 2);
  assert.equal((await bankReport(t, "bank")).credits[0].payout, "PO1");
  assert.equal((await bankReport(t, "audit")).audit.length, 3);
  assert.equal((await bankReport(t, "imports")).imports.length, 2);
  assert.equal((await bankReport(t, "rates")).rates[0].bps, 150);
  assert.equal((await bankReport(t, "payments")).payments.length, 0);
  assert.equal(posts, before);
});
test("statement scope, idempotent concurrent imports, collision and preview substitution protection", async () => {
  const t = await merchant(),
    otherTenant = await merchant();
  await setup(t);
  const item = await send(t),
    file = payoutFile(item);
  assert.equal(
    (await statementApi(t, { action: "preview", file }, viewer)).code,
    "forbidden",
  );
  assert.equal(
    (await statementApi(otherTenant, { action: "preview", file })).code,
    "settlement_account",
  );
  const { digest } = await statementApi(t, { action: "preview", file });
  const cmd = { action: "import", digest, file, password };
  assert.equal(
    (await statementApi(t, { ...cmd, password: "bad" })).code,
    "invalid_credentials",
  );
  assert.equal(
    (await statementApi(t, { ...cmd, file: payoutFile(item, "DIFFERENT") }))
      .code,
    "stale_version",
  );
  const saved = await Promise.all([statementApi(t, cmd), statementApi(t, cmd)]);
  assert.equal(saved[0].id, saved[1].id);
  assert.deepEqual(saved.map((r) => r.duplicate).sort(), [false, true]);
  assert.equal((await bankReport(t)).payouts.length, 1);
  assert.equal((await bankReport(otherTenant)).payouts.length, 0);
  const changed = {
    ...file,
    csv: file.csv.replace("line1", "line2").replace("PO1", "PO2"),
  };
  assert.equal(
    (await statementApi(t, { action: "preview", file: changed })).code,
    "settlement_duplicate",
  );
  const replaced = await statementApi(t, {
    action: "retire",
    kind: "import",
    id: saved[0].id,
    password,
    reason: "Updated statement",
  });
  assert.equal(replaced.kind, "ok");
  assert.equal((await statementApi(t, cmd)).code, "stale_version");
  assert.equal((await bankReport(t)).payouts.length, 0);
  assert.notEqual(await importCSV(t, file), saved[0].id);
  await pool.query("UPDATE tenants SET suspended=true WHERE tenant=$1", [t]);
  assert.equal((await statementApi(t, rateCommand())).code, "tenant_suspended");
});
test("manual bank pairing requires evidence and excludes cross-merchant, wrong amount and reused entries", async () => {
  const t = await merchant(),
    b = await merchant();
  await setup(t);
  const item = await send(t);
  await webhook(last, t);
  await statementApi(t, rateCommand());
  await importCSV(t, payoutFile(item));
  await importCSV(b, bankFile("OTHER"));
  const bank = await importCSV(t, {
    source: "bank",
    csv: bankFile("UNKNOWN").csv + "\nCR2,2026-12-29,XOF,97,OTHER",
  });
  const p = (await bankReport(t)).payouts[0];
  assert.equal(p.status, "waiting");
  const d = await statementApi(t, { action: "detail", id: p.id });
  assert.equal(d.candidates.length, 1);
  const cmd = {
    action: "link",
    id: p.id,
    credit: d.candidates[0].id,
    reason: "trace verified",
    password,
  };
  const foreign = (await bankReport(b, "bank")).credits[0];
  const wrong = (await bankReport(t, "bank")).credits.find(
    (c) => c.amount === 97,
  );
  for (const c of [foreign, wrong])
    assert.equal(
      (await statementApi(t, { ...cmd, credit: c.id })).code,
      "settlement_pair",
    );
  assert.deepEqual(await statementApi(t, cmd), { kind: "ok" });
  assert.equal((await bankReport(t)).payouts[0].status, "matched");
  assert.equal((await statementApi(t, cmd)).code, "settlement_pair");
  const retire = {
    action: "retire",
    kind: "import",
    id: bank,
    reason: "Correction",
    password,
  };
  assert.equal((await statementApi(t, retire)).code, "settlement_linked");
  assert.deepEqual(await statementApi(t, { ...cmd, credit: null }), {
    kind: "ok",
  });
  assert.deepEqual(await statementApi(t, retire), { kind: "ok" });
  assert.equal((await bankReport(t, "bank")).credits.length, 0);
  await importCSV(t, bankFile());
  assert.equal((await bankReport(t)).payouts[0].status, "matched");
});
test("ambiguity never chooses the nearest amount and contract dates control fee findings", async () => {
  const t = await merchant();
  await setup(t);
  const item = await send(t);
  await webhook(last, t);
  await importCSV(t, payoutFile(item));
  await importCSV(t, {
    source: "bank",
    csv: bankFile().csv + "\nCR2,2026-12-30,XOF,91,TR100",
  });
  await statementApi(t, rateCommand({ ...tariff, effective: "2027-01-01" }));
  const initial = (await bankReport(t)).payouts[0];
  assert.equal(initial.credit, null);
  assert.deepEqual(initial.issues, ["missing_rate", "ambiguous"]);
  await statementApi(t, rateCommand({ ...tariff, bps: 100 }));
  const p = (await bankReport(t)).payouts[0];
  assert.equal(p.feeDelta, 1);
  assert.ok(p.issues.includes("fee"));
  assert.deepEqual(
    await statementApi(t, {
      action: "retire",
      kind: "rate",
      id: p.rate.id,
      reason: "Wrong terms",
      password,
    }),
    { kind: "ok" },
  );
  assert.equal((await bankReport(t)).payouts[0].rate, null);
});

test("bank files over the ordinary JSON limit keep stable pagination and reject partial imports", async () => {
  const t = await merchant();
  const rows = Array.from(
    { length: 1500 },
    (_, n) => "B-" + n + ",2026-12-22,XOF,100," + "x".repeat(64) + n,
  );
  const file = { source: "bank", csv: bankHeader + rows.join("\n") };
  assert.ok(Buffer.byteLength(file.csv) > 102400);
  assert.equal(
    (
      await statementApi(t, {
        action: "preview",
        file: { ...file, csv: file.csv + "\nB-over,2026-12-22,XOF,100," },
      })
    ).code,
    "settlement_format",
  );
  assert.equal((await bankReport(t, "bank")).credits.length, 0);
  await importCSV(t, file);
  const first = await bankReport(t, "bank");
  const next = await bankReport(t, "bank", { page: 1 });
  assert.equal(first.more, true);
  assert.equal(
    new Set([...first.credits, ...next.credits].map((c) => c.id)).size,
    40,
  );
  const exact = await bankReport(t, "bank", { search: "B-1499" });
  assert.equal(exact.credits.length, 1);
  assert.equal(exact.more, false);
});
test("aggregate refunds and chargebacks are checked against the original collection", async () => {
  const t = await merchant();
  await setup(t);
  const item = await send(t);
  await webhook(last, t);
  const file = payoutFile(item);
  const base = "PO1,2026-12-28,XOF,8,8,";
  file.csv =
    file.csv.replace(",TR100,98,", ",8,8,") +
    "\n" +
    base +
    "line2,refund," +
    item.reference +
    ",-60,0,-60\n" +
    base +
    "line3,chargeback," +
    item.reference +
    ",-50,0,-50\n" +
    base +
    "line4,adjustment,,20,0,20";
  await importCSV(t, file);
  const [p] = (await bankReport(t)).payouts;
  const d = await statementApi(t, { action: "detail", id: p.id });
  assert.deepEqual(
    d.lines.map((l) => l.issues),
    [["missing_rate"], ["amount"], ["amount"], ["adjustment"]],
  );
  assert.equal(d.status, "review");
  assert.equal(d.adjustments, -90);
});

for (const f of hosted) {
  test(
    f.provider +
      " payout export resolves a confirmed checkout and a credit in a different month without contacting the PSP",
    async () => {
      const t = await merchant();
      const { save, collect, notify, send } = hostedClient(t, f);
      await save();
      const stripe = f.provider === "stripe";
      const currency = stripe ? "USD" : "EUR";
      const payment = await collect(currency);
      const session = f.state.last;
      f.paid();
      assert.equal(await notify(f.notification()), 200);
      await runtime.reconcile();
      assert.equal((await send()).collections[0].status, "confirmed");
      const before = calls();
      const csv = stripe
        ? "automatic_payout_id,automatic_payout_effective_at,balance_transaction_id,currency,reporting_category,gross,fee,net,payment_metadata[payrako_id],payment_metadata[payrako_account],trace_id\n" +
          [
            "po_42",
            "2026-12-30",
            "tx_1",
            "usd",
            "charge",
            "1.29",
            "0.04",
            "1.25",
            session.client_reference_id,
            f.storeId,
            "RT09",
          ].join(",")
        : "Merchant Account,Batch Number,Type,Modification Reference,Creation Date,Net Currency,Net Debit (NC),Net Credit (NC),Gross Currency,Gross Credit (GC),Gross Debit (GC),Commission (NC),Merchant Reference\n" +
          [
            f.storeId,
            4,
            "Settled",
            "ref1",
            "2026-12-29",
            "EUR",
            "",
            "1.25",
            "EUR",
            "1.29",
            "",
            "0.04",
            session.reference,
          ].join(",") +
          "\n" +
          [
            f.storeId,
            4,
            "MerchantPayout",
            "TX99XT batch 4",
            "2026-12-30",
            "EUR",
            "1.25",
            "",
            "",
            "",
            "",
            "",
            "",
          ].join(",");
      const account = { provider: f.provider, store: f.storeId };
      await importCSV(t, { source: f.provider, ...account, csv });
      await importCSV(t, {
        source: "bank",
        csv:
          bankHeader +
          [
            "BK1",
            "2027-01-02",
            currency,
            "1.25",
            stripe ? "RT09" : "TX99XT",
          ].join(","),
      });
      assert.equal(
        (
          await statementApi(
            t,
            rateCommand({
              ...account,
              currency,
              effective: "2026-12-30",
              bps: 150,
              fixed: 2,
            }),
          )
        ).kind,
        "ok",
      );
      const report = await bankReport(t, "payouts", {
        search: payment.orderId,
        currency,
      });
      assert.equal(report.totals.received, 125);
      assert.equal(report.payouts[0].status, "matched");
      assert.equal(report.payouts[0].feeDelta, 0);
      assert.equal(
        (await bankReport(t, "bank", { currency })).credits.length,
        0,
      );
      assert.equal(
        (await bankReport(t, "bank", { currency, month: "2027-01" })).credits[0]
          .entry,
        "BK1",
      );
      assert.equal((await bankReport(t)).totals.count, 0);
      assert.deepEqual(calls(), before);
    },
  );
}

const streams = (t, c = { action: "history", page: 0 }, auth) =>
  request(t, c, auth, "settlements/sources");
const feedUrl = "https://example.org/private-stream";
const connection = () => ({
  driver: "bank_feed",
  label: "Banque test",
  minutes: 60,
  next: 1,
  secret: key(),
  endpoint: feedUrl,
});
const enroll = (setup) => ({
  action: "create",
  setup,
  consent: true,
  password,
});
const control = ({ id, version }, action, extra = {}) => ({
  id,
  version,
  action,
  password,
  ...extra,
});
const replied = (obj) => ({ status: 200, body: JSON.stringify(obj) });
const statement = (sequence, csv) => replied({ sequence, csv });
async function sourceTenant(ctx) {
  const t = await merchant();
  ctx.after(async () => {
    await pool.query(
      "UPDATE statement_sources SET due_at=NULL,state='paused',lease=NULL,lease_until=NULL WHERE tenant=$1 AND state<>'removed'",
      [t],
    );
  });
  return t;
}
async function connectSource(t, setup = connection()) {
  assert.deepEqual(await streams(t, enroll(setup)), { kind: "ok" });
  const list = await streams(t);
  assert.equal(list.kind, "snapshot", list.code);
  assert.ok(!JSON.stringify(list).includes(setup.secret));
  return list.sources[0];
}
test("statement sync protects enrollment, scopes, rotation, secret storage and disconnect", async (ctx) => {
  const t = await sourceTenant(ctx),
    b = await merchant(),
    spec = connection();
  assert.equal((await streams(t, undefined, viewer)).code, "forbidden");
  assert.equal(
    (await streams(t, { ...enroll(spec), password: "bad" })).code,
    "invalid_credentials",
  );
  assert.equal(
    (
      await streams(
        t,
        enroll({ ...spec, endpoint: "https://127.0.0.1/private" }),
      )
    ).code,
    "sync_blocked",
  );
  const s = await connectSource(t, spec);
  assert.equal((await streams(t, enroll(spec))).code, "sync_duplicate");
  assert.equal((await streams(b, control(s, "disconnect"))).code, "not_found");
  assert.deepEqual((await streams(b)).sources, []);
  const raw = async () =>
    (await pool.query("SELECT * FROM statement_sources WHERE tenant=$1", [t]))
      .rows[0];
  for (const val of [spec.secret, feedUrl, "private-stream"])
    assert.ok(!JSON.stringify(await raw()).includes(val));
  const replacement = key();
  assert.equal(
    (await streams(t, control(s, "rotate", { secret: replacement }))).kind,
    "ok",
  );
  assert.equal((await streams(t, control(s, "pause"))).code, "stale_version");
  let auth;
  fetchStatement = async (url, headers) => {
    auth = headers.Authorization;
    return { status: 204, body: "" };
  };
  await runtime.sync.poll();
  assert.equal(auth, "Bearer " + replacement);
  const latest = await streams(t);
  assert.equal(latest.runs[0].outcome, "waiting");
  assert.equal(
    (await streams(t, control(latest.sources[0], "disconnect"))).kind,
    "ok",
  );
  assert.equal((await raw()).envelope, null);
  assert.equal((await streams(t)).sources.length, 0);
  assert.equal((await streams(t)).runs.length, 1);
});
test("statement sync serializes workers and compares overlapping bank and merchant statements atomically", async (ctx) => {
  const t = await sourceTenant(ctx);
  await setup(t);
  const item = await send(t);
  await webhook(last, t);
  await statementApi(t, rateCommand());
  await importCSV(t, bankFile());
  const s = await connectSource(t);
  let reads = 0;
  fetchStatement = async (url) => {
    reads++;
    assert.equal(url.searchParams.get("sequence"), "1");
    return statement(1, bankFile().csv + "\nC2,2026-12-30,XOF,150,TR102");
  };
  const workers = await Promise.all([
    runtime.sync.poll(),
    runtime.sync.poll(),
    runtime.sync.poll(),
  ]);
  assert.equal(workers.filter(Boolean).length, 1);
  const state = await streams(t);
  assert.equal(reads, 1);
  assert.equal(state.runs[0].outcome, "imported", state.runs[0].code);
  assert.equal(state.runs[0].ignored, 1);
  assert.equal(state.runs[0].added, 1);
  assert.equal(state.sources[0].position, 2);
  assert.equal((await bankReport(t, "bank")).credits.length, 2);
  await streams(t, control(s, "pause"));
  const spec = {
    ...connection(),
    driver: "payout_feed",
    provider: "jeko",
    store: shop.id,
  };
  const payout = await connectSource(t, spec);
  fetchStatement = async (url) =>
    statement(Number(url.searchParams.get("sequence")), payoutFile(item).csv);
  await runtime.sync.poll();
  const report = await bankReport(t);
  assert.equal(report.payouts[0].status, "matched");
  assert.equal((await streams(t, control(payout, "run"))).kind, "ok");
  await runtime.sync.poll();
  const duplicate = await streams(t);
  assert.equal(duplicate.runs[0].outcome, "unchanged", duplicate.runs[0].code);
  assert.equal((await bankReport(t)).payouts.length, 1);
  assert.equal(
    (await streams(t, control(duplicate.sources[0], "run"))).kind,
    "ok",
  );
  fetchStatement = async () => statement(3, payoutFile(item, "DIFFERENT").csv);
  await runtime.sync.poll();
  assert.equal((await streams(t)).runs[0].code, "sync_conflict");
  assert.deepEqual((await bankReport(t)).payouts[0].issues, ["source_changed"]);
});
test("statement sync rejects conflicting credits and retired evidence cannot be revived", async (ctx) => {
  const t = await sourceTenant(ctx),
    prior = await importCSV(t, bankFile());
  const s = await connectSource(t);
  const csv = bankFile("TR100", 99).csv + "\nCR2,2026-12-22,XOF,1,T22";
  fetchStatement = async () => statement(1, csv);
  await runtime.sync.poll();
  const view = await streams(t);
  assert.equal(view.sources[0].position, 1);
  assert.equal(view.sources[0].state, "attention");
  assert.equal(view.sources[0].error, "sync_conflict");
  const { credits } = await bankReport(t, "bank");
  assert.equal(credits.length, 1);
  assert.equal(credits[0].amount, 98);
  assert.equal(credits[0].changed, true);
  await statementApi(t, {
    action: "retire",
    kind: "import",
    id: prior,
    password,
    reason: "Correction",
  });
  await streams(t, control(s, "run"));
  await runtime.sync.poll();
  assert.deepEqual(
    (await bankReport(t, "bank")).credits.map((c) => c.entry),
    ["CR2"],
  );
  assert.equal((await streams(t)).sources[0].position, 2);
});
test("statement sync cancels in-flight requests on pause and reclaims expired jobs without stale writes", async (ctx) => {
  const t = await sourceTenant(ctx),
    s = await connectSource(t);
  const hold = Promise.withResolvers(),
    started = Promise.withResolvers();
  fetchStatement = async () => {
    started.resolve();
    return hold.promise;
  };
  const running = runtime.sync.poll();
  await started.promise;
  assert.equal((await streams(t, control(s, "run"))).code, "sync_busy");
  await streams(t, control(s, "pause"));
  hold.resolve(statement(1, bankFile().csv));
  await running;
  assert.equal((await streams(t)).runs[0].outcome, "cancelled");
  assert.equal((await bankReport(t, "bank")).credits.length, 0);
  await streams(t, control((await streams(t)).sources[0], "resume"));
  const second = Promise.withResolvers(),
    inflight = Promise.withResolvers();
  fetchStatement = async () => {
    inflight.resolve();
    return second.promise;
  };
  const losing = runtime.sync.poll();
  await inflight.promise;
  await pool.query(
    "UPDATE statement_sources SET lease_until=now()-interval '1 second' WHERE tenant=$1",
    [t],
  );
  fetchStatement = async () => statement(1, bankFile().csv);
  await runtime.sync.poll();
  second.resolve(statement(1, bankFile("OTHER", 50).csv));
  await losing;
  assert.deepEqual(
    (await streams(t)).runs.map((r) => r.outcome),
    ["imported", "expired", "cancelled"],
  );
  const [credit] = (await bankReport(t, "bank")).credits;
  assert.equal(credit.amount, 98);
  assert.equal(credit.changed, false);
});
test("statement sync preserves its cursor over throttling, restart and vault key rotation", async (ctx) => {
  const t = await sourceTenant(ctx),
    spec = connection(),
    s = await connectSource(t, spec);
  fetchStatement = async () => ({
    status: 429,
    retryAfter: 800,
    body: spec.secret,
  });
  await runtime.sync.poll();
  const view = await streams(t);
  assert.equal(view.sources[0].error, "sync_rate");
  assert.equal(view.runs[0].outcome, "retry");
  assert.ok(Date.parse(view.sources[0].due) - Date.now() > 750000);
  assert.equal(view.sources[0].position, 1);
  assert.ok(!JSON.stringify(view).includes(spec.secret));
  await app.close();
  const next = "feedtest:" + key();
  assert.ok((await rotateLive(next + "," + activeKeys)) > 0);
  assert.equal(await rotateLive(next), 0);
  await start(next);
  await streams(t, control(s, "run"));
  fetchStatement = async (url, headers) => {
    assert.equal(headers.Authorization, "Bearer " + spec.secret);
    return statement(2, bankFile().csv);
  };
  await runtime.sync.poll();
  assert.equal((await streams(t)).runs[0].code, "sync_sequence");
  assert.equal((await bankReport(t, "bank")).credits.length, 0);
});
test("statement sync enforces merchant suspension, active PSP binding and manager revocation", async (ctx) => {
  const t = await sourceTenant(ctx),
    spec = {
      ...connection(),
      driver: "payout_feed",
      provider: "jeko",
      store: shop.id,
    };
  assert.equal((await streams(t, enroll(spec))).code, "sync_account");
  await setup(t);
  await connectSource(t, spec);
  let sent = 0;
  fetchStatement = async () => {
    sent++;
    return { status: 204, body: "" };
  };
  await pool.query("UPDATE tenants SET suspended=true WHERE tenant=$1", [t]);
  assert.equal(await runtime.sync.poll(), false);
  await pool.query("UPDATE tenants SET suspended=false WHERE tenant=$1", [t]);
  await pool.query("UPDATE statement_sources SET actor=$2 WHERE tenant=$1", [
    t,
    reader,
  ]);
  await runtime.sync.poll();
  assert.equal((await streams(t)).sources[0].error, "sync_access");
  assert.equal(sent, 0);
});

const dated = new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10);
const qsetup = () => ({
  driver: "qonto",
  account: randomUUID(),
  login: "example-42",
  since: dated,
  label: "Compte principal",
  minutes: 60,
  secret: key(),
});
const qentry = (account, extra = {}) => ({
  id: randomUUID(),
  bank_account_id: account,
  amount_cents: 125,
  currency: "EUR",
  side: "credit",
  status: "completed",
  settled_at: dated + "T11:00:00Z",
  reference: "TRACK-12",
  ...extra,
});
const qpage = (entries, page = 1, next = null, count = entries.length) =>
  replied({
    transactions: entries,
    meta: { current_page: page, next_page: next, total_count: count },
  });
test("statement sync reads Stripe automatic payout items and Qonto paginated credits, catches a late reversal", async (ctx) => {
  const t = await sourceTenant(ctx),
    f = hosted[0];
  const { save, collect, notify } = hostedClient(t, f);
  await save();
  const item = await collect("EUR");
  f.paid();
  await notify(f.notification());
  await runtime.reconcile();
  const stripe = {
    driver: "stripe",
    label: "Stripe EUR",
    store: f.storeId,
    minutes: 360,
    since: dated,
    secret: "rk_live_" + key(),
  };
  const bank = qsetup(),
    first = qentry(bank.account),
    second = qentry(bank.account, {
      reference: "Some narrative with private info",
    });
  const q = await connectSource(t, bank);
  const p = await connectSource(t, stripe);
  const rate = {
    store: f.storeId,
    provider: "stripe",
    effective: dated,
    currency: "EUR",
    bps: 150,
    fixed: 2,
  };
  await statementApi(t, rateCommand(rate));
  const payout = {
    id: "po_12",
    livemode: true,
    automatic: true,
    currency: "eur",
    amount: 125,
    arrival_date: Date.parse(dated) / 1000,
    status: "paid",
    reconciliation_status: "completed",
    trace_id: { value: "TRACK-12" },
  };
  const arrivals = [];
  const list = (data, has_more = false) =>
    replied({ object: "list", data, has_more });
  const sent = () => hosted[0].calls.length,
    n = sent();
  fetchStatement = async (url, h) => {
    const params = url.searchParams;
    if (url.hostname === "thirdparty.qonto.com") {
      assert.equal(h.Authorization, bank.login + ":" + bank.secret);
      assert.equal(params.get("bank_account_id"), bank.account);
      assert.equal(params.get("side"), "credit");
      arrivals.push(params.get("page"));
      return params.get("page") === "1"
        ? qpage([first], 1, 2, 2)
        : qpage([second], 2, null, 2);
    }
    assert.equal(url.hostname, "api.stripe.com");
    assert.equal(h.Authorization, "Bearer " + stripe.secret);
    if (url.pathname === "/v1/account")
      return replied({ id: f.storeId, object: "account" });
    if (url.pathname === "/v1/payouts")
      return params.get("starting_after") === "po_12"
        ? list([])
        : list([payout], true);
    assert.equal(url.pathname, "/v1/balance_transactions");
    assert.equal(params.get("payout"), payout.id);
    return list([
      {
        id: "txn_1",
        amount: 129,
        fee: 4,
        net: 125,
        currency: "eur",
        reporting_category: "charge",
        source: {
          id: "ch_42",
          metadata: { payrako_id: item.id, payrako_account: f.storeId },
        },
      },
    ]);
  };
  await runtime.collectStatements();
  assert.deepEqual(arrivals, ["1", "2"]);
  const runs = (await streams(t)).runs;
  assert.deepEqual(
    runs.map((x) => x.outcome),
    ["imported", "imported"],
    JSON.stringify(runs),
  );
  assert.equal(sent(), n);
  const filters = { currency: "EUR", month: dated.slice(0, 7) };
  const report = () => bankReport(t, "payouts", filters);
  assert.equal((await report()).payouts[0].status, "matched");
  assert.equal((await report()).totals.received, 125);
  assert.ok(
    !JSON.stringify(await bankReport(t, "bank", filters)).includes(
      "private info",
    ),
  );
  await streams(t, control(p, "pause"));
  await streams(t, control(q, "run"));
  fetchStatement = async () => qpage([{ ...first, status: "reversed" }]);
  await runtime.sync.poll();
  assert.equal((await streams(t)).runs[0].code, "sync_conflict");
  const reversed = await report();
  assert.deepEqual(reversed.payouts[0].issues, ["source_changed"]);
  assert.equal(reversed.payouts[0].variance, null);
  assert.equal(reversed.totals.received, 0);
  assert.equal(reversed.totals.paired, 0);
  const credits = await bankReport(t, "bank", filters);
  assert.equal(
    credits.credits.find((c) => c.entry === "qt:" + first.id).changed,
    true,
  );
});
test("statement sync stops before committing a partial Qonto window, never imports a different account", async (ctx) => {
  const t = await sourceTenant(ctx),
    bank = qsetup();
  const source = await connectSource(t, bank);
  fetchStatement = async (url) =>
    url.searchParams.get("page") === "1"
      ? qpage([qentry(bank.account)], 1, 2, 2)
      : qpage([qentry(randomUUID())], 2, null, 2);
  await runtime.sync.poll();
  const view = await streams(t);
  assert.equal(view.sources[0].error, "sync_account");
  assert.equal(view.sources[0].position, source.origin);
  assert.equal((await bankReport(t, "imports")).imports.length, 0);
});
test("statement sync requests Adyen batch reports sequentially and keeps the next missing batch", async (ctx) => {
  const t = await sourceTenant(ctx),
    f = hosted[1];
  const { save, collect, notify } = hostedClient(t, f);
  await save();
  await collect();
  const session = f.state.last;
  f.paid();
  await notify(f.notification());
  await runtime.reconcile();
  const spec = {
    driver: "adyen",
    store: f.storeId,
    label: "Adyen EUR",
    minutes: 60,
    next: 42,
    secret: key(),
  };
  const s = await connectSource(t, spec);
  const header =
    "Merchant Account,Batch Number,Type,Modification Reference,Creation Date,Net Currency,Net Debit (NC),Net Credit (NC),Gross Currency,Gross Credit (GC),Gross Debit (GC),Commission (NC),Merchant Reference";
  const csv = (n) =>
    header +
    "\n" +
    [
      f.storeId,
      n,
      "Settled",
      "ref1",
      dated,
      "EUR",
      "",
      "1.25",
      "EUR",
      "1.29",
      "",
      "0.04",
      session.reference,
    ].join(",") +
    "\n" +
    [
      f.storeId,
      n,
      "MerchantPayout",
      "TX473XT batch " + n,
      dated,
      "EUR",
      "1.25",
      "",
      "",
      "",
      "",
      "",
      "",
    ].join(",");
  fetchStatement = async (url, h) => {
    assert.equal(
      url.href,
      "https://ca-live.adyen.com/reports/download/MerchantAccount/" +
        f.storeId +
        "/settlement_detail_report_batch_42.csv",
    );
    assert.equal(h["X-API-Key"], spec.secret);
    return { status: 200, body: csv(42) };
  };
  await runtime.sync.poll();
  let view = await streams(t);
  assert.equal(view.sources[0].position, 43, view.sources[0].error);
  await streams(t, control(s, "run"));
  fetchStatement = async () => ({ status: 404, body: "" });
  await runtime.sync.poll();
  view = await streams(t);
  assert.equal(view.runs[0].outcome, "waiting");
  assert.equal(view.sources[0].position, 43);
  await streams(t, control(view.sources[0], "run"));
  fetchStatement = async () => ({ status: 200, body: csv(44) });
  await runtime.sync.poll();
  view = await streams(t);
  assert.equal(view.sources[0].error, "sync_sequence");
  assert.equal(view.sources[0].position, 43);
});

const cases = (
  t,
  cmd = { action: "history", filter: "active", page: 0 },
  auth = token,
) => request(t, cmd, auth, "settlements/cases");
const scanCases = async (t) =>
  assert.deepEqual(await cases(t, { action: "scan" }), { kind: "ok" });
const policyCommand = (options = {}) => ({
  action: "configure",
  version: 0,
  alerts: "off",
  destinationVersion: null,
  graceHours: 72,
  escalationHours: 24,
  orphans: false,
  password,
  ...options,
});
const assignCase = (c, action, extra = {}) => ({
  action,
  id: c.id,
  version: c.version,
  note: "Investigation interne",
  password,
  ...extra,
});
const caseDetail = async (t, c) =>
  cases(t, { action: "detail", id: c.id, page: 0 });
const caseView = (t, filter, extra = {}) =>
  cases(t, { action: "history", page: 0, filter, ...extra });
async function casePayout(t, amount = 98) {
  await setup(t);
  const item = await send(t);
  await importCSV(t, payoutFile(item));
  await importCSV(t, bankFile("TR100", amount));
  return item;
}
test("discrepancy scans create one case, fence a stale decision and close from corrected evidence without a dispatch", async () => {
  const t = await merchant();
  await casePayout(t);
  const n = posts;
  await Promise.all([scanCases(t), scanCases(t)]);
  const view = await cases(t);
  assert.equal(view.kind, "snapshot", JSON.stringify(view));
  assert.equal(view.counts.unread, 1);
  const [c] = view.cases;
  assert.equal(c.kind, "payout");
  assert.equal(c.version, 1);
  assert.deepEqual(c.evidence.issues, ["missing_rate", "not_confirmed"]);
  const first = await caseDetail(t, c);
  assert.equal(
    Date.parse(first.deadline) - Date.parse(c.openedAt),
    24 * 3600_000,
  );
  assert.equal(first.events.length, 1);
  assert.equal((await caseDetail(t, c)).events[0].delivery, null);
  assert.deepEqual(
    await cases(t, { action: "seen", id: c.id, version: c.version }),
    { kind: "ok" },
  );
  assert.equal((await cases(t, { action: "summary" })).counts.unread, 0);
  assert.equal(await webhook(last, t), 200);
  assert.equal((await cases(t, assignCase(c, "accept"))).code, "stale_version");
  await scanCases(t);
  const [updated] = (await cases(t)).cases;
  assert.equal(updated.id, c.id);
  assert.deepEqual(updated.evidence.issues, ["missing_rate"]);
  assert.equal(updated.unread, true);
  await statementApi(t, rateCommand());
  await scanCases(t);
  assert.equal((await cases(t)).counts.active, 0);
  const history = await caseDetail(t, c);
  assert.deepEqual(
    history.events.map((e) => e.action),
    ["resolved", "changed", "opened"],
  );
  assert.equal(history.item.state, "resolved");
  assert.equal(history.deadline, null);
  assert.equal(posts, n);
});
test("discrepancy decisions are tenant scoped, attributed, authenticated and versioned", async () => {
  const t = await merchant(),
    b = await merchant();
  await casePayout(t, 97);
  await scanCases(t);
  const [c] = (await cases(t)).cases;
  assert.equal(c.severity, "critical");
  assert.equal(c.evidence.variance, -1);
  assert.equal((await cases(t, undefined, viewer)).code, "forbidden");
  assert.equal((await caseDetail(b, c)).code, "not_found");
  assert.equal((await cases(b, assignCase(c, "claim"))).code, "not_found");
  assert.equal(
    (await cases(t, assignCase(c, "claim", { password: "bad" }))).code,
    "invalid_credentials",
  );
  assert.equal(
    (await cases(t, assignCase(c, "claim", { note: "" }))).code,
    "invalid_request",
  );
  const claim = assignCase(c, "claim");
  const result = await Promise.all([cases(t, claim), cases(t, claim)]);
  assert.deepEqual(result.map((r) => r.code ?? r.kind).sort(), [
    "ok",
    "stale_version",
  ]);
  const [mine] = (await caseView(t, "mine")).cases;
  assert.equal(mine.assignee, person);
  assert.equal((await cases(t, assignCase(mine, "note"))).kind, "ok");
  const owned = (await caseDetail(t, c)).item;
  await pool.query("UPDATE tenants SET suspended=true WHERE tenant=$1", [t]);
  assert.equal(
    (await cases(t, assignCase(owned, "accept"))).code,
    "tenant_suspended",
  );
  assert.equal((await cases(t, { action: "scan" })).code, "tenant_suspended");
  await pool.query("UPDATE tenants SET suspended=false WHERE tenant=$1", [t]);
  assert.equal((await cases(t, assignCase(owned, "accept"))).kind, "ok");
  await scanCases(t);
  assert.equal((await caseView(t, "accepted")).cases.length, 1);
  assert.equal((await bankReport(t)).payouts[0].status, "review");
  await statementApi(t, rateCommand());
  await scanCases(t);
  const d = await caseDetail(t, c);
  assert.equal(d.item.state, "open");
  assert.equal(d.events[0].action, "reopened");
  assert.equal(d.events[1].note, "Investigation interne");
  assert.equal(d.item.assignee, null);
});

test("discrepancy snooze, personal read markers, release, deadline and escalation do not repeat", async () => {
  const t = await merchant();
  const auth = secrets.token(),
    admin = await member(auth);
  await pool.query(
    "INSERT INTO memberships(organization,person,role) SELECT organization,$2,'admin' FROM merchant_profiles WHERE tenant=$1",
    [t, admin],
  );
  await setup(t);
  await send(t);
  assert.equal(await webhook(last, t, 900), 409);
  await scanCases(t);
  const [c] = (await cases(t)).cases;
  assert.equal(c.kind, "receipt");
  assert.equal(c.evidence.reason, "amount");
  await cases(t, assignCase(c, "claim"));
  const owned = (await caseDetail(t, c)).item;
  assert.equal((await cases(t)).counts.unread, 0);
  assert.equal((await cases(t, undefined, auth)).counts.unread, 1);
  assert.equal(
    (await cases(t, assignCase(owned, "defer", { hours: 3 }), auth)).code,
    "case_assigned",
  );
  assert.equal((await cases(t, assignCase(owned, "release"), auth)).kind, "ok");
  const free = (await caseDetail(t, c)).item;
  await cases(t, assignCase(free, "defer", { hours: 3 }));
  assert.equal((await cases(t)).counts.deferred, 1);
  await pool.query(
    "UPDATE reconciliation_cases SET wake_at=now()-interval '1 minute' WHERE tenant=$1",
    [t],
  );
  await scanCases(t);
  assert.equal((await caseDetail(t, c)).events[0].action, "reminder");
  await pool.query(
    "UPDATE reconciliation_cases SET opened_at=now()-interval '25 hours' WHERE tenant=$1",
    [t],
  );
  await scanCases(t);
  await scanCases(t);
  const detail = await caseDetail(t, c);
  assert.equal(detail.item.escalated, true);
  assert.equal(detail.events.filter((e) => e.action === "escalated").length, 1);
  assert.equal(
    (await cases(t, assignCase(detail.item, "defer", { hours: 2 }))).code,
    "stale_version",
  );
  await monitor(t, { action: "review", id: c.subject });
  await scanCases(t);
  assert.equal((await caseDetail(t, c)).item.state, "resolved");
});
test("discrepancy webhook alerts require consent and verified destination, replay stable redacted signed events", async () => {
  const t = await merchant(),
    b = await merchant();
  const cmd = policyCommand({ alerts: "critical", destinationVersion: 1 });
  assert.equal((await cases(t, cmd)).code, "case_destination");
  const { secret } = await monitor(t, destination());
  assert.equal((await cases(t, cmd)).code, "case_destination");
  await monitor(t, verifyDestination);
  assert.equal((await cases(t, cmd)).kind, "ok");
  assert.equal((await cases(t, cmd)).code, "stale_version");
  await casePayout(t, 85);
  await scanCases(t);
  await scanCases(t);
  const [c] = (await cases(t)).cases;
  const n = posts;
  const [queued] = (await caseDetail(t, c)).events;
  assert.equal(queued.delivery, "queued");
  await pool.query("UPDATE tenants SET suspended=true WHERE tenant=$1", [t]);
  await runtime.deliverAlerts();
  assert.equal(shipments.filter((s) => s.event.id === queued.id).length, 0);
  await pool.query("UPDATE tenants SET suspended=false WHERE tenant=$1", [t]);
  modeDelivery = "fail";
  for (let i = 0; i < 6; i++) {
    await pool.query(
      "UPDATE reconciliation_events SET due_at=now() WHERE tenant=$1 AND delivery='queued'",
      [t],
    );
    await Promise.all([runtime.deliverAlerts(), runtime.deliverAlerts()]);
  }
  const failed = await caseView(t, "failed");
  assert.equal(failed.counts.failed, 1);
  const [dead] = (await caseDetail(t, c)).events;
  assert.equal(dead.delivery, "dead");
  assert.equal(dead.tries, 6);
  const replay = {
    action: "retry",
    id: dead.id,
    version: dead.replays,
    password,
  };
  assert.equal((await cases(b, replay)).code, "stale_version");
  assert.equal((await cases(t, replay)).kind, "ok");
  assert.equal((await cases(t, replay)).code, "stale_version");
  modeDelivery = "ok";
  await runtime.deliverAlerts();
  const copies = shipments.filter((s) => s.event.id === dead.id);
  assert.equal(copies.length, 7);
  assert.equal(new Set(copies.map((s) => s.body)).size, 1);
  const { headers, body, event } = copies[0];
  assert.equal(
    headers["webhook-signature"],
    "v1," +
      createHmac("sha256", Buffer.from(secret.slice(6), "base64"))
        .update(event.id + "." + headers["webhook-timestamp"] + "." + body)
        .digest("base64"),
  );
  assert.equal(event.type, "reconciliation.opened");
  assert.equal(event.data.id, c.id);
  assert.deepEqual(Object.keys(event.data).sort(), [
    "id",
    "issues",
    "kind",
    "severity",
    "state",
    "version",
  ]);
  assert.equal((await cases(t)).counts.failed, 0);
  await cases(t, assignCase(c, "accept"));
  assert.equal((await caseDetail(t, c)).events[0].delivery, "queued");
  await monitor(t, destination(1));
  assert.equal((await cases(t)).policy.alerts, "off");
  assert.equal((await caseDetail(t, c)).events[0].delivery, "cancelled");
  await runtime.deliverAlerts();
  assert.equal(posts, n);
});
test("discrepancy scans honor grace, optional orphans, pagination, search and withdrawal", async () => {
  const t = await merchant();
  const day = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const file = await importCSV(t, {
    source: "bank",
    csv:
      bankHeader +
      Array.from(
        { length: 55 },
        (_, i) => "BANK-" + i + "," + day + ",XOF,98,TRANSFER" + i,
      ).join("\n"),
  });
  await scanCases(t);
  assert.equal((await cases(t)).counts.active, 0);
  await cases(t, policyCommand({ orphans: true, graceHours: 72 }));
  await scanCases(t);
  assert.equal((await cases(t)).counts.active, 0);
  await cases(t, policyCommand({ version: 1, orphans: true, graceHours: 0 }));
  await scanCases(t);
  await scanCases(t);
  const first = await cases(t);
  assert.equal(first.counts.active, 55);
  assert.equal(first.cases.length, 20);
  assert.equal(first.more, true);
  assert.equal((await caseView(t, "active", { page: 2 })).cases.length, 15);
  assert.equal(
    (await caseView(t, "active", { search: "BANK-51", kind: "credit" })).cases
      .length,
    1,
  );
  await statementApi(t, {
    action: "retire",
    kind: "import",
    id: file,
    reason: "Replaced evidence",
    password,
  });
  await scanCases(t);
  await scanCases(t);
  assert.equal((await cases(t)).counts.active, 0);
  assert.equal((await caseView(t, "resolved")).more, true);
});
test("discrepancy worker detects source errors and recovery without a browser, never emits an alert by default", async (ctx) => {
  const t = await sourceTenant(ctx);
  const s = await connectSource(t);
  fetchStatement = async () => ({ status: 403, body: "private" });
  await runtime.sync.poll();
  await pool.query(
    "INSERT INTO reconciliation_watch(tenant) SELECT tenant FROM merchant_profiles WHERE tenant<>$1 ON CONFLICT DO NOTHING",
    [t],
  );
  await pool.query(
    "UPDATE reconciliation_watch SET due_at=now()+interval '1 hour'",
  );
  await runtime.checkCases();
  const view = await cases(t);
  assert.ok(view.lastScan);
  assert.equal(view.cases.length, 1);
  const [c] = view.cases;
  assert.equal(c.kind, "source");
  assert.equal(c.evidence.reason, "report_key");
  assert.equal((await caseDetail(t, c)).events[0].delivery, null);
  await streams(t, control(s, "run"));
  await scanCases(t);
  assert.equal((await caseDetail(t, c)).item.version, c.version);
  fetchStatement = async () => ({ status: 204, body: "" });
  await runtime.sync.poll();
  await pool.query(
    "UPDATE reconciliation_watch SET due_at=now()-interval '1 hour' WHERE tenant=$1",
    [t],
  );
  await Promise.all([runtime.checkCases(), runtime.checkCases()]);
  assert.equal((await caseDetail(t, c)).item.state, "resolved");
});
test("discrepancy overdue payments, conflicting receipts and missing allocations follow the actual evidence", async () => {
  const t = await merchant();
  const initial = await cases(t, { action: "summary" });
  assert.equal(initial.policy.graceHours, 72);
  assert.equal(
    (
      await pool.query(
        "SELECT tenant FROM reconciliation_watch WHERE tenant=$1",
        [t],
      )
    ).rowCount,
    0,
  );
  await setup(t);
  const payment = await send(t);
  await scanCases(t);
  assert.deepEqual((await cases(t)).policy, initial.policy);
  assert.equal((await cases(t)).counts.active, 0);
  await cases(t, policyCommand({ graceHours: 0 }));
  await scanCases(t);
  const [late] = (await cases(t)).cases;
  assert.deepEqual(late.evidence.issues, ["overdue"]);
  assert.equal(await webhook(last, t, 900), 409);
  await scanCases(t);
  const [mismatch] = (await caseView(t, "critical")).cases;
  assert.deepEqual(mismatch.evidence.issues, ["receipt_conflict"]);
  assert.equal(mismatch.evidence.reason, "amount");
  assert.deepEqual(
    await monitor(t, { action: "review", id: mismatch.subject }),
    { ok: true },
  );
  assert.equal(await webhook(last, t), 200);
  await scanCases(t);
  assert.equal((await cases(t)).counts.active, 0);
  await cases(t, policyCommand({ version: 1, graceHours: 0, orphans: true }));
  await scanCases(t);
  const [unallocated] = (await cases(t)).cases;
  assert.equal(unallocated.id, late.id);
  assert.deepEqual(unallocated.evidence.issues, ["unallocated"]);
  await importCSV(t, payoutFile(payment));
  await scanCases(t);
  assert.equal((await caseDetail(t, late)).item.state, "resolved");
});
test("discrepancy failed payment webhook survives a queued replay without triggering recursive alerts", async () => {
  const t = await merchant();
  await setup(t);
  await activate(t);
  await cases(t, policyCommand({ alerts: "all", destinationVersion: 1 }));
  await send(t);
  await webhook(last, t);
  await pool.query(
    "UPDATE live_deliveries SET state='dead',tries=6,reason='network',due_at=NULL WHERE tenant=$1 AND event<>'webhook.test'",
    [t],
  );
  await scanCases(t);
  const [failed] = (await cases(t)).cases;
  assert.equal(failed.kind, "delivery");
  assert.equal((await caseDetail(t, failed)).events[0].delivery, null);
  assert.deepEqual(
    await monitor(t, {
      action: "replay",
      id: failed.subject,
      version: 1,
      password,
    }),
    { ok: true },
  );
  await scanCases(t);
  assert.equal((await caseDetail(t, failed)).item.version, failed.version);
  await runtime.deliver();
  await scanCases(t);
  assert.equal((await caseDetail(t, failed)).item.state, "resolved");
});
const noticeRequests = [];
let providerStatus = 200;
function noticeTransport(url, init) {
  noticeRequests.push({ url, ...init });
  if (providerStatus === 0) throw Error("ambiguous");
  if (providerStatus !== 200)
    return Response.json(
      { untrusted: "not persisted" },
      { status: providerStatus },
    );
  if (url === "https://api.djosend.com/api/v1/messages")
    return Response.json(
      {
        success: true,
        data: { id: randomUUID(), channel: "sms", status: "queued" },
      },
      { status: 202 },
    );
  if (url.startsWith("https://api.resend.com/"))
    return Response.json({ id: randomUUID() });
  if (url.startsWith("https://api.twilio.com/"))
    return Response.json(
      { sid: "SM" + randomBytes(16).toString("hex"), status: "queued" },
      { status: 201 },
    );
  return Response.json({ messageId: 123 }, { status: 201 });
}
const noticePrefs = {
  topics: ["activity", "followup", "closure"],
  locale: "fr",
  priority: "all",
  dailyLimit: 20,
};
const emailRoute = () => ({
  provider: "resend",
  medium: "email",
  recipient: "alerts-" + randomUUID() + "@example.org",
  sender: "team@example.org",
  secret: key(),
});
const smsRoute = () => ({
  provider: "twilio",
  medium: "sms",
  recipient: "+12025550177",
  sender: "+12025550178",
  account: "AC" + randomBytes(16).toString("hex"),
  keyId: "SK" + randomBytes(16).toString("hex"),
  secret: key(),
});
const notices = (
  t,
  cmd = { action: "history", page: 0, filter: "all" },
  auth = token,
) => request(t, cmd, auth, "settlements/notifications");
const enrollChannel = (address, settings = noticePrefs) => ({
  action: "enroll",
  password,
  address,
  settings,
  consent: true,
});
const actOn = (c, action, extra = {}) => ({
  action,
  password,
  id: c.id,
  version: c.version,
  ...extra,
});
const channel = (t, id) =>
  notices(t).then((r) => r.channels.find((c) => c.id === id));
const lastCode = () => {
  const { url, body } = noticeRequests.at(-1);
  const data = url.includes("twilio.com")
    ? new URLSearchParams(body).get("Body")
    : JSON.parse(body);
  return (
    typeof data === "string"
      ? data
      : (data.text ?? data.content ?? data.textContent ?? data.body)
  ).match(/\b\d{6}\b/)[0];
};
async function enrollActive(t, address, prefs = noticePrefs) {
  providerStatus = 200;
  assert.deepEqual(await notices(t, enrollChannel(address, prefs)), {
    kind: "ok",
  });
  const pending = (await notices(t)).channels.find(
    (c) => c.state === "pending" && c.medium === address.medium,
  );
  assert.ok(pending);
  await runtime.sendNotices();
  assert.deepEqual(
    await notices(t, actOn(pending, "verify", { code: lastCode() })),
    { kind: "ok" },
  );
  return channel(t, pending.id);
}
test("notification channel enrollment is scoped, step-up protected, encrypted and verified with no automatic opt-in", async () => {
  const t = await merchant(),
    b = await merchant(),
    address = emailRoute();
  const cmd = enrollChannel(address);
  assert.equal((await notices(t, undefined, viewer)).code, "forbidden");
  assert.equal(
    (await notices(t, { ...cmd, password: key() })).code,
    "invalid_credentials",
  );
  assert.equal(
    (await notices(t, { ...cmd, consent: false })).code,
    "invalid_request",
  );
  assert.equal(
    (await notices(t, enrollChannel({ ...address, provider: "twilio" }))).code,
    "invalid_request",
  );
  assert.equal(
    (
      await notices(
        t,
        enrollChannel({ ...address, sender: "x@a.co\r\nBcc:test@example.org" }),
      )
    ).code,
    "invalid_request",
  );
  assert.equal((await notices(t, cmd)).kind, "ok");
  assert.equal((await notices(t, cmd)).code, "notice_duplicate");
  const [pending] = (await notices(t)).channels;
  assert.equal(pending.state, "pending");
  assert.equal((await notices(b, actOn(pending, "remove"))).code, "not_found");
  assert.equal(
    (await notices(t, actOn(pending, "test"))).code,
    "stale_version",
  );
  assert.equal(
    (await notices(t, actOn(pending, "resend"))).code,
    "notice_rate",
  );
  await runtime.sendNotices();
  const otp = lastCode();
  const rows = await pool.query(
    "SELECT * FROM notice_channels WHERE tenant=$1",
    [t],
  );
  const data = JSON.stringify([
    rows.rows,
    await notices(t),
    (await pool.query("SELECT * FROM notice_jobs WHERE tenant=$1", [t])).rows,
  ]);
  for (const value of [address.secret, address.sender, address.recipient])
    assert.ok(!data.includes(value));
  assert.ok(!JSON.stringify(await notices(t)).includes('"' + otp + '"'));
  const wrong = otp === "111111" ? "222222" : "111111";
  for (let i = 0; i < 5; i++)
    assert.equal(
      (await notices(t, actOn(pending, "verify", { code: wrong }))).code,
      "notice_code",
    );
  assert.equal(
    (await notices(t, actOn(pending, "verify", { code: otp }))).code,
    "notice_expired",
  );
  await pool.query(
    "UPDATE notice_jobs SET created_at=now()-interval '2 minutes' WHERE tenant=$1",
    [t],
  );
  assert.equal((await notices(t, actOn(pending, "resend"))).kind, "ok");
  await runtime.sendNotices();
  const next = await channel(t, pending.id);
  assert.equal(next.attempts, 0);
  assert.equal(
    (await notices(t, actOn(pending, "verify", { code: otp }))).code,
    "stale_version",
  );
  assert.equal(
    (await notices(t, actOn(next, "verify", { code: lastCode() }))).kind,
    "ok",
  );
  const active = await channel(t, next.id);
  assert.equal(active.state, "active");
  await notices(t, actOn(active, "remove"));
  assert.equal((await notices(t)).channels.length, 0);
  assert.equal(
    (
      await pool.query("SELECT envelope FROM notice_channels WHERE tenant=$1", [
        t,
      ])
    ).rows[0].envelope,
    null,
  );
});
test("notification channel outbox dispatches one alert per selected revision without disturbing the existing webhook and payments", async () => {
  const t = await merchant();
  const email = await enrollActive(t, emailRoute());
  const sms = await enrollActive(t, smsRoute(), {
    ...noticePrefs,
    priority: "critical",
  });
  await activate(t);
  await cases(t, policyCommand({ alerts: "all", destinationVersion: 1 }));
  const item = await casePayout(t);
  const before = posts,
    n = noticeRequests.length;
  await Promise.all([scanCases(t), scanCases(t)]);
  const [ticket] = (await cases(t)).cases;
  const [event] = (await caseDetail(t, ticket)).events;
  assert.equal(event.delivery, "queued");
  let view = await notices(t);
  assert.equal(view.jobs.filter((j) => j.purpose === "case").length, 1);
  assert.equal(view.jobs[0].channelId, email.id);
  assert.equal(view.jobs[0].caseId, ticket.id);
  await Promise.all([runtime.sendNotices(), runtime.sendNotices()]);
  assert.equal(noticeRequests.length, n + 1);
  assert.ok(noticeRequests.at(-1).body.includes(ticket.id));
  assert.ok(!noticeRequests.at(-1).body.includes(item.orderId));
  await cases(t, assignCase(ticket, "note"));
  await scanCases(t);
  assert.equal((await notices(t)).jobs.length, 3);
  await pool.query(
    "UPDATE reconciliation_cases SET opened_at=now()-interval '2 days' WHERE tenant=$1",
    [t],
  );
  await scanCases(t);
  view = await notices(t);
  assert.equal(view.jobs.filter((j) => j.state === "queued").length, 2);
  await runtime.sendNotices();
  assert.equal(
    (await notices(t)).jobs.filter((j) => j.state === "accepted").length,
    5,
  );
  assert.equal((await channel(t, sms.id)).used, 1);
  assert.equal(posts, before);
  await monitor(t, destination(1));
});
test("notification channel Djosend validates an optional sender, verifies a recipient and scopes delivery to this merchant", async () => {
  const t = await merchant();
  const address = {
    medium: "sms",
    provider: "djosend",
    recipient: "+2250700000000",
    secret: key(),
  };
  for (const invalid of [
    { ...address, sender: "Payrako" },
    { ...address, recipient: "0700000000" },
    { ...address, medium: "email" },
    { ...address, account: "extra" },
  ]) {
    assert.equal(
      (await notices(t, enrollChannel(invalid))).code,
      "invalid_request",
    );
  }
  const channel = await enrollActive(t, address);
  assert.equal(channel.sender, "");
  assert.equal(channel.state, "active");
  const codeRequest = noticeRequests.at(-1);
  assert.equal(codeRequest.headers["x-api-key"], address.secret);
  assert.equal(
    Object.hasOwn(JSON.parse(codeRequest.body), "senderNameId"),
    false,
  );
  await notices(t, actOn(channel, "test"));
  const start = noticeRequests.length;
  for (const status of [429, 200]) {
    providerStatus = status;
    await pool.query(
      "UPDATE notice_jobs SET due_at=now() WHERE tenant=$1 AND state='queued'",
      [t],
    );
    await runtime.sendNotices();
  }
  const [attempt, retry] = noticeRequests.slice(start);
  assert.equal(attempt.body, retry.body);
  assert.equal(
    attempt.headers["Idempotency-Key"],
    retry.headers["Idempotency-Key"],
  );
  assert.notEqual(
    attempt.headers["Idempotency-Key"],
    codeRequest.headers["Idempotency-Key"],
  );
  const snapshot = await notices(t, {
    action: "history",
    filter: "sms",
    page: 0,
  });
  assert.equal(snapshot.jobs[0].state, "accepted");
  assert.equal(snapshot.jobs[0].tries, 2);
  assert.ok(!JSON.stringify(snapshot).includes(address.secret));
  assert.ok(!JSON.stringify(snapshot).includes(address.recipient));
});
test("notification channel ambiguous SMS stops and throttled email preserves idempotency across retries", async () => {
  const t = await merchant(),
    email = await enrollActive(t, emailRoute()),
    sms = await enrollActive(t, smsRoute());
  await notices(t, actOn(sms, "test"));
  providerStatus = 0;
  await runtime.sendNotices();
  const [unknown] = (await notices(t)).jobs;
  assert.equal(unknown.state, "uncertain");
  assert.equal(unknown.retryable, false);
  const dismiss = {
    action: "dismiss",
    password,
    id: unknown.id,
    version: unknown.replays,
  };
  assert.equal(
    (await notices(t, { ...dismiss, action: "retry" })).code,
    "stale_version",
  );
  assert.deepEqual(await notices(t, { action: "summary" }), {
    kind: "summary",
    issues: 1,
  });
  await notices(t, dismiss);
  await notices(t, actOn(email, "test"));
  const n = noticeRequests.length;
  for (const status of [429, 503, 0, 200]) {
    providerStatus = status;
    await pool.query(
      "UPDATE notice_jobs SET due_at=now() WHERE tenant=$1 AND state='queued'",
      [t],
    );
    await runtime.sendNotices();
  }
  const copies = noticeRequests.slice(n);
  assert.equal(copies.length, 4);
  assert.equal(
    new Set(copies.map((c) => c.headers["Idempotency-Key"])).size,
    1,
  );
  assert.equal(new Set(copies.map((c) => c.body)).size, 1);
  const view = await notices(t);
  assert.equal(view.issues, 0);
  assert.equal(view.jobs[0].state, "accepted");
});
test("notification channel versions cancel superseded sends and preserve paused state during credential rotation", async () => {
  const t = await merchant();
  const address = emailRoute(),
    c = await enrollActive(t, address);
  assert.equal((await notices(t, actOn(c, "test"))).kind, "ok");
  const [paused, stale] = await Promise.all([
    notices(t, actOn(c, "pause")),
    notices(t, actOn(c, "pause")),
  ]);
  assert.equal([paused, stale].filter((r) => r.kind === "ok").length, 1);
  assert.equal([paused, stale].find((r) => r.code)?.code, "stale_version");
  const view = await notices(t);
  assert.equal(view.jobs[0].state, "cancelled");
  const [p] = view.channels;
  assert.equal(p.state, "paused");
  await notices(
    t,
    actOn(p, "rules", {
      settings: {
        ...noticePrefs,
        locale: "en",
        priority: "critical",
        topics: ["closure"],
      },
    }),
  );
  const edited = await channel(t, p.id);
  assert.equal(edited.state, "paused");
  assert.equal(edited.priority, "critical");
  await app.close();
  const next = "notice:" + key();
  await rotateLive(next + "," + activeKeys);
  assert.equal(await rotateLive(next), 0);
  await start(next);
  await notices(t, actOn(edited, "resume"));
  const resumed = await channel(t, p.id);
  assert.equal(resumed.state, "active");
  const replacement = {
    ...enrollChannel({ ...address, provider: "brevo", secret: key() }),
    replace: { id: resumed.id, version: resumed.version },
  };
  await pool.query(
    "UPDATE notice_jobs SET created_at=now()-interval '2 minutes' WHERE tenant=$1",
    [t],
  );
  assert.equal((await notices(t, replacement)).kind, "ok");
  assert.equal((await notices(t, replacement)).code, "stale_version");
  const pending = await channel(t, p.id);
  assert.equal(pending.state, "pending");
  await runtime.sendNotices();
  assert.equal(
    noticeRequests.at(-1).url,
    "https://api.brevo.com/v3/smtp/email",
  );
  assert.equal(
    noticeRequests.at(-1).headers["api-key"],
    replacement.address.secret,
  );
  await pool.query(
    "UPDATE notice_channels SET expires_at=now()-interval '1 second',changed_at=now()-interval '2 days' WHERE tenant=$1",
    [t],
  );
  assert.equal(
    (await notices(t, actOn(pending, "verify", { code: lastCode() }))).code,
    "notice_expired",
  );
  await cleanNotices();
  assert.equal((await notices(t)).channels.length, 0);
});
test("notification channel rolling budget, pause, tenant isolation, failure review and manual replay", async () => {
  const t = await merchant(),
    otherTenant = await merchant();
  const c = await enrollActive(t, emailRoute(), {
    ...noticePrefs,
    dailyLimit: 1,
    topics: ["activity"],
  });
  await pool.query("UPDATE tenants SET suspended=true WHERE tenant=$1", [t]);
  assert.equal((await notices(t, actOn(c, "test"))).code, "tenant_suspended");
  await pool.query("UPDATE tenants SET suspended=false WHERE tenant=$1", [t]);
  await notices(t, actOn(c, "test"));
  providerStatus = 401;
  await runtime.sendNotices();
  const [failed] = (await notices(t)).jobs;
  assert.equal(failed.failure, "credentials");
  const retry = {
    action: "retry",
    id: failed.id,
    version: failed.replays,
    password,
  };
  assert.equal((await notices(otherTenant, retry)).code, "stale_version");
  assert.equal((await notices(t, retry)).kind, "ok");
  assert.equal((await notices(t, retry)).code, "stale_version");
  providerStatus = 200;
  await runtime.sendNotices();
  await cases(t, policyCommand({ graceHours: 0, orphans: true }));
  await importCSV(t, {
    source: "bank",
    csv: bankHeader + "C1,2024-01-10,XOF,98,T-901\nC2,2024-01-10,XOF,105,T-902",
  });
  await scanCases(t);
  // Two claims for the same channel serialize the rolling allowance.
  await runtime.sendNotices();
  await runtime.sendNotices();
  const history = await notices(t);
  assert.equal(history.channels[0].used, 1);
  assert.equal(
    history.jobs.filter((j) => j.purpose === "case" && j.state === "accepted")
      .length,
    1,
  );
  assert.equal(history.jobs.filter((j) => j.failure === "limit").length, 1);
  assert.equal(
    (await notices(t, { action: "history", filter: "issues", page: 0 })).jobs
      .length,
    1,
  );
});
test("notification channel leases fence abandoned non-idempotent sends and stop during suspension", async () => {
  const t = await merchant(),
    sms = await enrollActive(t, {
      ...smsRoute(),
      provider: "brevo",
      keyId: undefined,
      account: undefined,
      sender: "Payrako",
    });
  await notices(t, actOn(sms, "test"));
  await pool.query("UPDATE tenants SET suspended=true WHERE tenant=$1", [t]);
  const n = noticeRequests.length;
  await runtime.sendNotices();
  assert.equal(noticeRequests.length, n);
  await pool.query("UPDATE tenants SET suspended=false WHERE tenant=$1", [t]);
  await pool.query(
    "UPDATE notice_jobs SET state='sending',tries=1,due_at=now()-interval '45 seconds' WHERE tenant=$1 AND purpose='test'",
    [t],
  );
  await runtime.sendNotices();
  assert.equal(noticeRequests.length, n);
  assert.equal((await notices(t)).jobs[0].state, "uncertain");
});

const track = (c, hookSecret) =>
  actOn(c, hookSecret ? "track" : "untrack", {
    trackingVersion: c.trackingVersion,
    ...(hookSecret ? { hookSecret } : {}),
  });
const svixKey = () => "whsec_" + randomBytes(32).toString("base64");
const callback = (c, headers, body) =>
  fetch(base + new URL(c.callback).pathname, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body,
  }).then((r) => r.status);
function svix(c, secret, reference, event = "delivered", options = {}) {
  const id = options.id ?? randomUUID(),
    ts = String(Math.floor(Date.now() / 1000) + (options.offset ?? 0));
  const raw = JSON.stringify(
    {
      type: "email." + event,
      data: {
        email_id: reference,
        to: ["redacted@example.org"],
        subject: "excluded",
      },
    },
    null,
    2,
  );
  const signature = createHmac("sha256", Buffer.from(secret.slice(6), "base64"))
    .update([id, ts, raw].join("."))
    .digest("base64");
  return callback(
    c,
    {
      "svix-id": id,
      "svix-timestamp": ts,
      "svix-signature": "v1,bad v1," + signature,
    },
    raw + (options.tamper ? " " : ""),
  );
}
async function tracked(address, secret) {
  const t = await merchant(),
    c = await enrollActive(t, address);
  assert.equal(c.tracking, false);
  assert.equal((await notices(t, track(c, secret))).kind, "ok");
  const active = await channel(t, c.id);
  assert.equal(active.tracking, true);
  assert.equal(active.version, c.version);
  assert.equal((await notices(t, actOn(active, "test"))).kind, "ok");
  return { t, c: active };
}
async function acceptTest(response, before) {
  const saved = noticeTransport;
  let sent;
  noticeTransport = async (url, init) => {
    sent = { url, ...init };
    if (before) await before();
    return response;
  };
  try {
    await runtime.sendNotices();
  } finally {
    noticeTransport = saved;
  }
  assert.ok(sent);
  return sent;
}
const filtered = (t, filter) =>
  notices(t, { action: "history", page: 0, filter });
test("notification channel delivery tracking requires proof and isolates encrypted secrets across merchants and rotation", async () => {
  const t = await merchant(),
    b = await merchant(),
    c = await enrollActive(t, emailRoute());
  const secret = svixKey(),
    cmd = track(c, secret);
  assert.equal((await notices(t, cmd, viewer)).code, "forbidden");
  assert.equal((await notices(b, cmd)).code, "not_found");
  assert.equal(
    (await notices(t, { ...cmd, password: key() })).code,
    "invalid_credentials",
  );
  assert.equal((await notices(t, track(c, key()))).code, "notice_secret");
  assert.equal((await notices(t, cmd)).kind, "ok");
  assert.equal((await notices(t, cmd)).code, "stale_version");
  const active = await channel(t, c.id);
  const next = svixKey();
  assert.equal((await notices(t, track(active, next))).kind, "ok");
  const rotated = await channel(t, c.id);
  assert.equal(await svix(rotated, secret, randomUUID()), 401);
  assert.equal(await svix(rotated, next, randomUUID()), 200);
  assert.equal((await notices(t)).jobs[0].delivery, null);
  const rows = await pool.query(
    "SELECT * FROM notice_channels WHERE tenant=$1",
    [t],
  );
  const blob = JSON.stringify([rows.rows, await notices(t)]);
  for (const k of [secret, next]) assert.equal(blob.includes(k), false);
  await notices(t, track(rotated));
  assert.equal(await svix(rotated, next, randomUUID()), 401);
  assert.equal((await channel(t, c.id)).tracking, false);
});
test("notification channel Resend reconciles an early event and duplicate reports, ignores tampering and holds conflicts", async () => {
  const secret = svixKey(),
    id = randomUUID(),
    { t, c } = await tracked(emailRoute(), secret);
  const events = [];
  await acceptTest(Response.json({ id }), async () => {
    events.push(await svix(c, secret, id, "sent"));
  });
  assert.deepEqual(events, [200]);
  const snapshot = await notices(t);
  assert.equal(snapshot.jobs[0].delivery, "sent");
  assert.equal(snapshot.counts.waiting, 1);
  assert.equal(await svix(c, secret, id, "delivered", { offset: -601 }), 401);
  assert.equal(await svix(c, secret, id, "delivered", { tamper: true }), 401);
  assert.equal(await svix(c, secret, id, "opened"), 200);
  const duplicate = randomUUID();
  assert.deepEqual(
    await Promise.all(
      [1, 2, 3].map(() => svix(c, secret, id, "delivered", { id: duplicate })),
    ),
    [200, 200, 200],
  );
  await svix(c, secret, id, "delivery_delayed");
  await svix(c, secret, id, "delivered");
  const delivered = await filtered(t, "delivered");
  assert.equal(delivered.jobs[0].delivery, "delivered");
  assert.equal(delivered.jobs[0].state, "accepted");
  assert.equal(delivered.jobs[0].timeline.length, 3);
  assert.equal(delivered.counts.delivered, 1);
  assert.ok(delivered.channels[0].lastReportAt);
  await svix(c, secret, id, "bounced");
  const [conflict] = (await filtered(t, "issues")).jobs;
  assert.equal(conflict.delivery, "conflict");
  assert.equal(conflict.retryable, false);
  const ref = { password, id: conflict.id, version: conflict.replays };
  assert.equal(
    (await notices(t, { ...ref, action: "retry" })).code,
    "stale_version",
  );
  await notices(t, { ...ref, action: "dismiss" });
  assert.equal((await notices(t)).issues, 0);
  await svix(c, secret, id, "complained");
  assert.equal((await notices(t)).issues, 1);
  const { rows } = await pool.query(
    "SELECT * FROM notice_reports WHERE tenant=$1",
    [t],
  );
  assert.equal(rows.length, 5);
  for (const value of [
    id,
    duplicate,
    secret,
    "excluded",
    "redacted@example.org",
  ])
    assert.ok(!JSON.stringify(rows).includes(value));
});
test("notification channel Djosend binds signed DLR metadata and keeps delivery distinct from submission", async () => {
  const secret = key(),
    id = randomUUID(),
    { t, c } = await tracked(
      {
        medium: "sms",
        provider: "djosend",
        sender: "",
        recipient: "+2250700000000",
        secret: key(),
      },
      secret,
    );
  await acceptTest(
    Response.json(
      { success: true, data: { id, channel: "sms", status: "queued" } },
      { status: 202 },
    ),
  );
  const event = randomUUID(),
    ts = String(Math.floor(Date.now() / 1000)),
    type = "message.delivery_report";
  const body = JSON.stringify({
    id: event,
    type,
    occurredAt: new Date().toISOString(),
    version: 1,
    data: { messageId: id, status: "failed" },
  });
  const sig = createHmac("sha256", secret)
    .update(ts + "." + body)
    .digest("hex");
  const headers = {
    "x-djosend-event-id": event,
    "x-djosend-event-type": type,
    "x-djosend-timestamp": ts,
    "x-djosend-signature": "v1=bad, v1=" + sig,
  };
  assert.equal(
    await callback(c, { ...headers, "x-djosend-event-id": randomUUID() }, body),
    401,
  );
  assert.equal(await callback(c, headers, body + " "), 401);
  assert.equal(await callback(c, headers, body), 200);
  assert.equal(await callback(c, headers, body), 200);
  const result = await filtered(t, "undelivered");
  assert.equal(result.jobs[0].delivery, "failed");
  assert.equal(result.jobs[0].timeline.length, 1);
  assert.equal(result.jobs[0].state, "accepted");
  assert.equal(result.issues, 1);
  assert.equal(result.counts.undelivered, 1);
});
for (const medium of ["email", "sms"])
  test(
    "notification channel Brevo " +
      medium +
      " only accepts the correct bearer, medium and message reference",
    async () => {
      const secret = key(),
        email = medium === "email";
      const { t, c } = await tracked(
        email
          ? { ...emailRoute(), provider: "brevo" }
          : {
              medium,
              provider: "brevo",
              sender: "Shop",
              recipient: "+12025550177",
              secret: key(),
            },
        secret,
      );
      const id = email ? randomUUID() + "@relay.example" : 123456789;
      await acceptTest(
        Response.json(
          { messageId: email ? "<" + id + ">" : id },
          { status: 201 },
        ),
      );
      const headers = { Authorization: "Bearer " + secret };
      const data = email
        ? { event: "delivered", "message-id": id }
        : { msg_status: "delivered", messageId: id };
      assert.equal(
        await callback(
          c,
          { Authorization: "Bearer " + key() },
          JSON.stringify(data),
        ),
        401,
      );
      await callback(
        c,
        headers,
        JSON.stringify({ event: "delivered", "message-id": "other" }),
      );
      assert.equal((await filtered(t, "waiting")).jobs[0].delivery, "waiting");
      await pool.query(
        "UPDATE notice_jobs SET accepted_at=now()-interval '25 hours' WHERE tenant=$1 AND tracking_epoch IS NOT NULL",
        [t],
      );
      assert.equal(
        (await filtered(t, "issues")).jobs[0].delivery,
        "unconfirmed",
      );
      assert.equal(await callback(c, headers, JSON.stringify(data)), 200);
      assert.equal((await notices(t)).issues, 0);
      assert.equal((await notices(t)).jobs[0].delivery, "delivered");
      await notices(t, actOn(c, "remove"));
      assert.equal(await callback(c, headers, JSON.stringify(data)), 401);
    },
  );
test("notification channel Twilio signs the exact operator URL and all form fields and requires the matching account", async () => {
  const secret = key().slice(0, 32),
    address = smsRoute(),
    { t, c } = await tracked(address, secret);
  const sid = "SM" + key().slice(0, 32);
  const sent = await acceptTest(
    Response.json({ sid, status: "queued" }, { status: 201 }),
  );
  const form = new URLSearchParams(sent.body);
  assert.equal(form.get("StatusCallback"), c.callback);
  assert.ok(
    c.callback.startsWith("https://alerts.example.org/hooks/alerts/twilio/"),
  );
  assert.ok(!sent.body.includes(secret));
  const submit = async (account, url = c.callback) => {
    const params = {
      MessageStatus: "delivered",
      MessageSid: sid,
      AccountSid: account,
      To: address.recipient,
      NewField: "A & B",
    };
    const value =
      url +
      Object.keys(params)
        .sort()
        .map((k) => k + params[k])
        .join("");
    const sig = createHmac("sha1", secret).update(value).digest("base64");
    return callback(
      c,
      {
        "Content-Type": "application/x-www-form-urlencoded",
        "X-Twilio-Signature": sig,
      },
      new URLSearchParams(params).toString(),
    );
  };
  assert.equal(await submit(address.account, c.callback + "/"), 401);
  assert.equal(await submit("AC" + key().slice(0, 32)), 401);
  assert.equal(await submit(address.account), 200);
  assert.equal((await notices(t)).jobs[0].delivery, "delivered");
});
test("notification channel stopping tracking leaves sends active and does not let old events bind after reenabling", async () => {
  const secret = svixKey(),
    id = randomUUID(),
    { t, c } = await tracked(emailRoute(), secret);
  await acceptTest(Response.json({ id }));
  assert.equal((await notices(t, track(c))).kind, "ok");
  const stopped = await channel(t, c.id);
  assert.equal(stopped.state, "active");
  assert.equal((await notices(t)).jobs[0].delivery, "stopped");
  assert.equal(await svix(c, secret, id), 401);
  assert.equal((await notices(t, track(stopped, secret))).kind, "ok");
  assert.equal(await svix(c, secret, id), 200);
  assert.equal((await notices(t)).jobs[0].delivery, "stopped");
});

// The fixture never contacts a payment provider. Live API admission is
// granted to individual test tenants, independently of manager sessions.
const enrollMachine = async (tenant) => {
  enabledTenants.add(tenant);
  const codes = secrets.codes();
  await pool.query("UPDATE people SET factor=$1,recovery=$2 WHERE id=$3", [
    secrets.seal(secrets.enroll("test").secret, "factor:" + person),
    codes.map(secrets.digest),
    person,
  ]);
  return async (command = {}, auth = token, provider = "keys") =>
    request(
      tenant,
      { password, factor: codes.shift(), ...command },
      auth,
      provider,
    );
};
const issueLive = (scopes = ["read", "payments"]) => ({
  action: "issue",
  name: "Store server",
  days: 30,
  consent: true,
  scopes,
});
const keyView = (tenant, auth = token) =>
  request(tenant, undefined, auth, "keys");
const directOrder = () => ({
  reference: randomUUID(),
  currency: "XOF",
  amount: 100,
  paymentMethod: "wave",
  customer: { phone: "2250700000000" },
});
const cardOrder = () => ({
  reference: randomUUID(),
  currency: "EUR",
  amount: 199,
  paymentMethod: "hosted",
});
async function paymentApi(secret, body, key, path = "", extra = {}) {
  const response = await fetch(base + "/v1/merchant/payments" + path, {
    method: body ? "POST" : "GET",
    headers: {
      Authorization: "Bearer " + secret,
      "Content-Type": "application/json",
      ...(key ? { "Idempotency-Key": key } : {}),
      ...extra,
    },
    body: JSON.stringify(body),
  });
  const result = await response.json();
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.ok(response.headers.get("x-request-id"));
  for (const sensitive of [
    secret,
    account.apiKey,
    "2250700000000",
    hook,
    "requestIdFromProvider",
  ])
    assert(!JSON.stringify(result).includes(sensitive));
  return {
    result,
    status: response.status,
    replayed: response.headers.get("idempotency-replayed"),
  };
}
const paymentGet = async (secret, id) =>
  (await paymentApi(secret, undefined, undefined, "/" + id)).result;

test("merchant API: admission, fresh MFA, manager checks, digest-only storage, suspended emergency revocation", async () => {
  const t = await merchant();
  assert.equal((await keyView(t)).enabled, false);
  assert.equal((await keyView(t, viewer)).code, "forbidden");
  const issue = () => request(t, { ...issueLive(), password }, token, "keys");
  assert.equal((await issue()).code, "merchant_api_disabled");
  enabledTenants.add(t);
  assert.equal((await issue()).code, "mfa_setup_required");
  const admin = await enrollMachine(t);
  assert.equal((await issue()).code, "factor_required");
  assert.equal(
    (await admin({ ...issueLive(), consent: false })).code,
    "invalid_request",
  );
  assert.equal(
    (await admin(issueLive(["read", "refunds"]))).code,
    "invalid_request",
  );
  const { secret, id } = await admin(issueLive());
  assert.match(secret, /^prk_live_/);
  const current = await keyView(t);
  assert.equal(current.keys.length, 1);
  assert(!JSON.stringify(current).includes(secret));
  const db = await pool.query("SELECT * FROM live_api_keys WHERE tenant=$1", [
    t,
  ]);
  assert(!JSON.stringify(db.rows).includes(secret));
  assert.equal(
    (await pool.query("SELECT 1 FROM merchant_keys WHERE tenant=$1", [t]))
      .rowCount,
    0,
  );
  assert.equal((await keyView(t, secret)).code, "unauthorized");
  for (const bad of [token, "prk_test_fake", "prk_live_invalid"])
    assert.equal((await paymentApi(bad)).status, 401);
  assert.equal(
    (
      await paymentApi(secret, undefined, undefined, "", {
        "Payrako-Merchant": t,
      })
    ).status,
    403,
  );
  await pool.query("UPDATE tenants SET suspended=true WHERE tenant=$1", [t]);
  assert.equal((await paymentApi(secret)).status, 403);
  assert.equal((await admin(issueLive())).code, "tenant_suspended");
  enabledTenants.delete(t);
  assert.deepEqual(await admin({ action: "revoke", id, version: 1 }), {
    ok: true,
  });
  assert.equal((await paymentApi(secret)).status, 401);
});

test("merchant API: one durable dispatch across concurrent keys, rotation, restart, conflicts and callbacks", async () => {
  const t = await merchant();
  await setup(t);
  const admin = await enrollMachine(t);
  const first = await admin(issueLive()),
    second = await admin(issueLive());
  const intent = directOrder(),
    key = randomUUID(),
    count = posts;
  const results = await Promise.all(
    Array.from({ length: 12 }, (_, i) =>
      paymentApi(i % 2 ? first.secret : second.secret, intent, key),
    ),
  );
  assert.deepEqual([...new Set(results.map((r) => r.status))], [200]);
  assert.equal(new Set(results.map((r) => r.result.id)).size, 1);
  assert.equal(results.filter((r) => r.replayed === "false").length, 1);
  assert.equal(posts, count + 1);
  const { id } = results[0].result;
  const rotatedKey = await admin({
    action: "rotate",
    consent: true,
    id: first.id,
    version: 1,
    days: 90,
    overlap: 0,
  });
  assert.equal((await paymentApi(first.secret)).status, 401);
  await app.close();
  await start(activeKeys);
  const replay = await paymentApi(
    rotatedKey.secret,
    { ...intent, customer: { phone: "+2250700000000" } },
    key,
  );
  assert.equal(replay.result.id, id);
  assert.equal(replay.replayed, "true");
  assert.equal(replay.result.nextAction.type, "redirect");
  assert.equal(
    (await paymentApi(second.secret, { ...intent, amount: 101 }, key)).result
      .code,
    "idempotency_conflict",
  );
  assert.equal(
    (
      await paymentApi(
        second.secret,
        { ...intent, customer: { phone: "2250700000001" } },
        key,
      )
    ).status,
    409,
  );
  assert.equal(
    (await paymentApi(second.secret, intent, randomUUID())).result.code,
    "live_duplicate",
  );
  assert.equal((await paymentGet(second.secret, id)).nextAction, undefined);
  assert.equal(await webhook(last, t), 200);
  assert.equal((await paymentGet(second.secret, id)).status, "confirmed");
  assert.equal(
    (await paymentApi(second.secret, intent, key)).result.nextAction,
    undefined,
  );
  assert.equal((await keyView(t)).usedToday, 1);
  assert.equal(posts, count + 1);
  const {
    rows: [record],
  } = await pool.query(
    "SELECT c.actor,c.api_key_id,a.* FROM live_api_requests a JOIN live_collections c USING(tenant,id) WHERE a.tenant=$1",
    [t],
  );
  assert.equal(record.actor, null);
  assert.equal(record.api_key_id, record.key_id);
  assert(!JSON.stringify(record).includes(intent.customer.phone));
  assert(!JSON.stringify(record).includes(key));
});

test("merchant API: read scope, tenant isolation, cursor and UTC budget across rotated credentials", async () => {
  const t = await merchant();
  await setup(t);
  const admin = await enrollMachine(t);
  const writer = await admin(issueLive()),
    reader = await admin(issueLive(["read"]));
  const one = directOrder(),
    key = randomUUID(),
    count = posts;
  assert.equal((await paymentApi(reader.secret, one, key)).status, 403);
  assert.equal(
    (await paymentApi(writer.secret, one)).result.code,
    "idempotency_required",
  );
  assert.equal(
    (await paymentApi(writer.secret, { ...one, amount: 1001 }, key)).status,
    409,
  );
  assert.equal(
    (await paymentApi(writer.secret, { ...one, provider: "jeko" }, key)).status,
    400,
  );
  const { result: a } = await paymentApi(writer.secret, one, key);
  const { result: b } = await paymentApi(
    writer.secret,
    directOrder(),
    randomUUID(),
  );
  assert.equal(
    (await paymentApi(writer.secret, directOrder(), randomUUID())).status,
    429,
  );
  assert.equal((await paymentApi(writer.secret, one, key)).result.id, a.id);
  assert.equal((await paymentGet(reader.secret, a.id)).id, a.id);
  const page = async (q) =>
    (await paymentApi(reader.secret, undefined, undefined, "?" + q)).result;
  const first = await page("limit=1");
  assert.equal(first.nextCursor, b.id);
  assert.equal(first.data[0].nextAction, undefined);
  assert.deepEqual(
    (await page("after=" + b.id)).data.map((p) => p.id),
    [a.id],
  );
  assert.equal((await page("reference=" + one.reference)).data.length, 1);
  assert.equal(posts, count + 2);
  const otherTenant = await merchant(),
    otherAdmin = await enrollMachine(otherTenant);
  const foreign = await otherAdmin(issueLive());
  assert.equal((await paymentGet(foreign.secret, a.id)).code, "not_found");
  assert.deepEqual((await paymentApi(foreign.secret)).result.data, []);
});

test("merchant API: Jèko lost response stays unknown and manual confirmation cannot double-charge", async () => {
  const t = await merchant();
  await setup(t);
  const admin = await enrollMachine(t),
    { secret } = await admin(issueLive());
  const body = directOrder(),
    key = randomUUID(),
    count = posts;
  const { ticket } = await request(t, { ...order(), orderId: body.reference });
  mode = "timeout";
  const res = await paymentApi(secret, body, key);
  assert.equal(res.result.status, "unknown");
  assert.equal(
    (await admin(confirm(ticket), token, "jeko")).code,
    "live_duplicate",
  );
  assert.equal((await paymentApi(secret, body, key)).result.id, res.result.id);
  assert.equal(posts, count + 1);
});
test("merchant API: published policy, preflight failover, authorisation is distinct from capture", async (ctx) => {
  const { tenant } = await routed(ctx);
  const admin = await enrollMachine(tenant),
    { secret } = await admin(issueLive());
  const body = cardOrder(),
    key = randomUUID(),
    before = links();
  hosted[0].state.probeDown = 503;
  const response = await paymentApi(secret, body, key);
  assert.equal(response.result.provider, "adyen");
  assert.equal(response.result.status, "pending");
  assert.equal(response.result.nextAction.type, "redirect");
  assert.equal((await paymentApi(secret, body, key)).replayed, "true");
  const f = hosted[1];
  f.paid();
  assert.equal(await hostedClient(tenant, f).notify(f.notification()), 200);
  await runtime.reconcile();
  assert.equal(
    (await paymentGet(secret, response.result.id)).status,
    "authorized",
  );
  assert.equal(links(), before + 1);
});
test("merchant API: revocation during a probe prevents dispatch and leaves a recoverable preflight", async (ctx) => {
  const { tenant } = await routed(ctx);
  const admin = await enrollMachine(tenant),
    writer = await admin(issueLive()),
    reader = await admin(issueLive(["read"]));
  const body = cardOrder(),
    before = links();
  hosted[0].state.onProbe = async () => {
    await admin({ action: "revoke", id: writer.id, version: 1 });
  };
  const response = await paymentApi(writer.secret, body, randomUUID());
  assert.equal(response.status, 401);
  assert.equal(links(), before);
  await pool.query(
    "UPDATE live_route_runs SET created_at=now()-interval '2 minutes' WHERE tenant=$1",
    [tenant],
  );
  assert.equal(
    (await paymentApi(reader.secret)).result.data[0].status,
    "unavailable",
  );
});

test("merchant API: versioned ceilings, daily stop, replay and resumed admission", async () => {
  const tenant = await merchant();
  await setup(tenant);
  const admin = await enrollMachine(tenant),
    { secret } = await admin(issueLive());
  const cfg = {
    action: "limits",
    consent: true,
    version: 0,
    directMax: 100,
    hostedMax: 200,
    accepting: true,
    dailyLimit: 1,
  };
  assert.equal((await admin({ ...cfg, dailyLimit: 3 })).code, "invalid_limit");
  assert.deepEqual(await admin(cfg), { ok: true });
  assert.equal((await admin(cfg)).code, "stale_version");
  const intent = directOrder(),
    key = randomUUID();
  assert.equal(
    (await paymentApi(secret, { ...intent, amount: 101 }, key)).result.code,
    "amount_exceeded",
  );
  const { result } = await paymentApi(secret, intent, key);
  assert.equal(result.status, "pending");
  assert.equal(
    (await paymentApi(secret, directOrder(), randomUUID())).status,
    429,
  );
  assert.deepEqual(
    await admin({ ...cfg, version: 1, accepting: false, dailyLimit: 2 }),
    { ok: true },
  );
  assert.equal(
    (await paymentApi(secret, directOrder(), randomUUID())).result.code,
    "collection_paused",
  );
  assert.equal((await paymentApi(secret, intent, key)).result.id, result.id);
  assert.equal((await paymentGet(secret, result.id)).status, "pending");
  assert.deepEqual(await admin({ ...cfg, version: 2, dailyLimit: 2 }), {
    ok: true,
  });
  assert.equal(
    (await paymentApi(secret, directOrder(), randomUUID())).status,
    200,
  );
  assert.equal((await keyView(tenant)).usedToday, 2);
});

test("merchant API: rejects malformed input and enforces the per-merchant request budget", async () => {
  const tenant = await merchant(),
    admin = await enrollMachine(tenant),
    { secret } = await admin(issueLive());
  for (const [type, body, status] of [
    ["application/json", "{", 400],
    ["text/plain", "{}", 415],
    ["application/json", JSON.stringify({ ignored: "x".repeat(9000) }), 413],
  ]) {
    const response = await fetch(base + "/v1/merchant/payments", {
      method: "POST",
      headers: { Authorization: "Bearer " + secret, "Content-Type": type },
      body,
    });
    assert.equal(response.status, status);
    const value = await response.json();
    assert.equal(value.code, "invalid_request");
    assert.ok(value.requestId);
  }
  const { secret: other } = await admin(issueLive(["read"]));
  for (let i = 0; i < 120; i++)
    assert.equal((await paymentApi(i % 2 ? secret : other)).status, 200);
  assert.equal((await paymentApi(other)).status, 429);
  assert.equal((await keyView(tenant)).usedToday, 0);
});
test("merchant API: a lost Stripe response never falls back to Adyen", async (ctx) => {
  const { tenant } = await routed(ctx);
  const admin = await enrollMachine(tenant),
    { secret } = await admin(issueLive());
  const body = cardOrder(),
    key = randomUUID(),
    before = calls();
  hosted[0].state.timeout = true;
  const response = await paymentApi(secret, body, key);
  assert.equal(response.result.provider, "stripe");
  assert.equal(response.result.status, "unknown");
  const after = calls();
  assert.equal(before[1], after[1]);
  assert.equal(
    (await paymentApi(secret, body, key)).result.id,
    response.result.id,
  );
  assert.deepEqual(calls(), after);
});
async function checkoutCall(secret, path = "", body, key, payer = false) {
  const res = await fetch(
    base + (payer ? "/v1/checkout" : "/v1/merchant/checkout-sessions") + path,
    {
      method: body ? "POST" : "GET",
      headers: {
        Authorization: "Bearer " + secret,
        "Content-Type": "application/json",
        ...(key ? { "Idempotency-Key": key } : {}),
      },
      body: JSON.stringify(body),
    },
  );
  const data = await res.json();
  assert(!JSON.stringify(data).includes(secret));
  assert.equal(res.headers.get("cache-control"), "private, no-store");
  return {
    ...data,
    http: res.status,
    replay: res.headers.get("idempotency-replayed"),
  };
}
const consent = {
  paymentMethod: "wave",
  consent: true,
  phone: "+2250700000000",
};
const purchase = () => ({
  reference: randomUUID(),
  currency: "XOF",
  amount: 100,
});
const checkoutRead = (tenant) => request(tenant, undefined, token, "checkout");
async function checkoutFixture(t) {
  if (!t) {
    t = await merchant();
    await setup(t);
  }
  const admin = await enrollMachine(t);
  const writer = await admin(issueLive());
  const { profile } = await checkoutRead(t);
  const save = (v, updates) =>
    admin(
      {
        action: "publish",
        version: v,
        profile: { ...profile, enabled: true, ...updates },
        consent: true,
      },
      token,
      "checkout",
    );
  assert.deepEqual(await save(0, { name: "Atelier Lumière" }), { ok: true });
  const call = (path, body, key) =>
    checkoutCall(writer.secret, path, body, key);
  const issue = (body = purchase(), key = randomUUID()) => call("", body, key);
  return { t, admin, writer, call, issue, save };
}
const payer = (link, body) =>
  checkoutCall(new URL(link.url).hash.slice(1), "", body, undefined, true);
test("checkout v1: immutable branding, MFA and explicit opt-in", async () => {
  const t = await merchant();
  assert.equal((await checkoutRead(t)).available, false);
  assert.equal(
    (await request(t, undefined, viewer, "checkout")).code,
    "forbidden",
  );
  const { profile } = await checkoutRead(t);
  assert.equal(
    (
      await request(
        t,
        { action: "publish", profile, version: 0, consent: true, password },
        token,
        "checkout",
      )
    ).code,
    "mfa_setup_required",
  );
  await setup(t);
  const { issue, save } = await checkoutFixture(t);
  assert.equal((await save(0, {})).code, "stale_version");
  assert.equal(
    (await save(1, { methods: ["wave", "wave"] })).code,
    "invalid_request",
  );
  assert.equal(
    (await save(1, { logo: "https://example.org/image" })).code,
    "invalid_request",
  );
  const old = await issue();
  assert.equal(old.http, 200);
  assert.equal(
    (
      await save(1, {
        name: "New studio",
        logo: "A".repeat(49152),
        accent: "#336699",
        methods: ["mtn"],
        theme: "dark",
      })
    ).ok,
    true,
  );
  const current = await issue();
  assert.equal((await payer(old)).brand.name, "Atelier Lumière");
  const view = await payer(current);
  assert.equal(view.brand.name, "New studio");
  assert.deepEqual(view.brand.methods, ["mtn"]);
  assert.equal(view.brand.logo.length, 49152);
  assert.equal((await payer(current, consent)).http, 400);
  assert.equal((await save(2, { enabled: false })).ok, true);
  assert.equal((await payer(old)).http, 410);
  assert.equal((await issue()).code, "checkout_disabled");
});
test("checkout v1: one immutable order across links, dashboard, direct API and simultaneous confirmations", async () => {
  const { issue, writer, call } = await checkoutFixture();
  const p = purchase(),
    k = randomUUID(),
    beforeSend = posts;
  const sessions = await Promise.all(
    Array.from({ length: 5 }, () => issue(p, k)),
  );
  assert.equal(sessions[0].http, 200);
  assert.equal(new Set(sessions.map((s) => s.url)).size, 1);
  assert.equal(sessions.filter((s) => s.replay === "false").length, 1);
  const s = sessions[0];
  assert.equal(
    (await issue({ ...p, amount: 120 }, k)).code,
    "idempotency_conflict",
  );
  assert.equal((await issue(p)).code, "live_duplicate");
  assert.equal(
    (await paymentApi(writer.secret, { ...directOrder(), ...p }, randomUUID()))
      .result.code,
    "live_duplicate",
  );
  assert.equal((await payer(s, { ...consent, amount: 5 })).http, 400);
  assert.equal((await payer(s, { ...consent, consent: false })).http, 400);
  assert.equal(posts, beforeSend);
  const attempts = await Promise.all(
    Array.from({ length: 5 }, () => payer(s, consent)),
  );
  assert(attempts.every((r) => r.http === 200));
  assert.equal(posts, beforeSend + 1);
  assert.equal(
    (await payer(s, { ...consent, phone: "+2250700000001" })).code,
    "idempotency_conflict",
  );
  const read = await call("/" + s.id);
  assert.equal(read.status, "submitted");
  assert.equal(read.paymentStatus, "pending");
  assert.equal(
    (await paymentGet(writer.secret, read.paymentId)).reference,
    p.reference,
  );
  assert.equal((await call("/" + s.id + "/cancel", {})).http, 409);
  assert.equal((await issue(p, k)).url, null);
  await app.close();
  await start(activeKeys);
  const current = await payer(s);
  assert.equal(current.nextAction.type, "redirect");
  for (const field of ["phone", "paymentId", "keyId", "tenant", "provider"])
    assert(!(field in current));
  assert.equal(posts, beforeSend + 1);
});

test("checkout v1: isolation, read scope, no URL on reads, pagination and immediate revocation", async () => {
  const tenant = await merchant();
  await setup(tenant);
  const b = await checkoutFixture(),
    a = await checkoutFixture(tenant);
  const reader = await a.admin(issueLive(["read"]));
  const link = await a.issue();
  assert.equal(
    (await checkoutCall(reader.secret, "", purchase(), randomUUID())).http,
    403,
  );
  assert.equal((await b.call("/" + link.id)).http, 404);
  assert.equal((await b.call("/" + link.id + "/cancel", {})).http, 404);
  assert.equal(
    (await checkoutCall(reader.secret, "/" + link.id + "/cancel", {})).http,
    403,
  );
  assert(!("url" in (await checkoutCall(reader.secret, "/" + link.id))));
  const more = await a.issue();
  const page = await a.call("?limit=1");
  assert.equal(page.data[0].id, more.id);
  assert.equal((await a.call("?after=" + page.nextCursor)).data[0].id, link.id);
  assert.equal((await a.call("?reference=" + link.reference)).data.length, 1);
  const tokenPart = new URL(link.url).hash.slice(1);
  assert.equal(
    (await checkoutCall(tokenPart + "x", "", undefined, undefined, true)).http,
    410,
  );
  assert.equal((await checkoutCall(tokenPart)).http, 401);
  assert.equal(
    (await checkoutCall(a.writer.secret, "", undefined, undefined, true)).http,
    401,
  );
  await a.admin({ action: "revoke", id: a.writer.id, version: 1 });
  assert.equal((await payer(link, consent)).http, 401);
});
test("checkout v1: idempotent cancellation and expiry close the link and release the order", async () => {
  const { issue, call } = await checkoutFixture();
  const p = purchase(),
    a = await issue(p);
  for (let n = 0; n < 2; n++)
    assert.equal((await call("/" + a.id + "/cancel", {})).status, "cancelled");
  assert.equal((await payer(a, consent)).http, 410);
  const b = await issue(p);
  await pool.query(
    "UPDATE checkout_sessions SET created_at=created_at-interval '1 hour',expires_at=expires_at-interval '1 hour' WHERE id=$1",
    [b.id],
  );
  assert.equal((await call("/" + b.id)).status, "expired");
  assert.equal((await payer(b, consent)).http, 410);
  assert.equal((await issue(p)).http, 200);
});
test("checkout v1: rejected amount, revoked method, limits and paused grants are rechecked before dispatch", async () => {
  const { issue, admin, writer, call } = await checkoutFixture();
  const s = await issue();
  assert.equal(
    (await issue({ ...purchase(), amount: 1001 })).code,
    "amount_exceeded",
  );
  assert.equal(
    (await issue({ ...purchase(), returnUrl: "https://example.org" })).http,
    400,
  );
  const count = posts;
  await admin({
    action: "limits",
    version: 0,
    dailyLimit: 2,
    directMax: 1000,
    hostedMax: 1000,
    accepting: false,
    consent: true,
  });
  assert.equal((await payer(s, consent)).code, "collection_paused");
  assert.equal((await call("/" + s.id)).status, "open");
  await admin({
    action: "edit",
    id: writer.id,
    version: 1,
    consent: true,
    name: "Locked",
    scopes: ["read"],
  });
  assert.equal((await payer(s, consent)).http, 410);
  assert.equal(posts, count);
});
test("checkout v1: hosted payment dispatches once through the published policy, Adyen remains an authorization", async (ctx) => {
  const { tenant } = await routed(ctx);
  const { issue, call } = await checkoutFixture(tenant);
  const count = links();
  const s = await issue({ ...purchase(), currency: "EUR", amount: 199 });
  assert.equal(s.http, 200);
  assert.deepEqual((await payer(s)).brand.methods, ["hosted"]);
  assert.equal((await payer(s, consent)).http, 400);
  hosted[0].state.probeDown = 503;
  const result = await payer(s, { paymentMethod: "hosted", consent: true });
  assert.equal(result.nextAction.type, "redirect");
  assert.equal(links(), count + 1);
  const f = hosted[1];
  f.paid();
  await hostedClient(tenant, f).notify(f.notification());
  await runtime.reconcile();
  assert.equal((await payer(s)).status, "authorized");
  assert.equal((await call("/" + s.id)).paymentStatus, "authorized");
  assert.equal(
    (await payer(s, { paymentMethod: "hosted", consent: true })).nextAction,
    undefined,
  );
  assert.equal(links(), count + 1);
});
test("checkout v1: lost response remains unknown and never re-dispatches after retry", async () => {
  const { issue, call } = await checkoutFixture();
  const link = await issue(),
    before = posts;
  mode = "timeout";
  assert.equal((await payer(link, consent)).status, "unknown");
  mode = "pending";
  assert.equal((await payer(link, consent)).status, "unknown");
  assert.equal((await call("/" + link.id)).paymentStatus, "unknown");
  assert.equal(posts, before + 1);
});

test("checkout v1: cancellation racing payment never produces a cancelled charge", async () => {
  const { issue, call } = await checkoutFixture();
  const link = await issue();
  const previous = posts;
  const [closed, submitted] = await Promise.all([
    call("/" + link.id + "/cancel", {}),
    payer(link, consent),
  ]);
  const session = await call("/" + link.id);
  if (session.status === "cancelled") {
    assert.equal(closed.status, "cancelled");
    assert.equal(submitted.http, 410);
    assert.equal(posts, previous);
    assert.equal(session.paymentId, null);
  } else {
    assert.equal(session.status, "submitted");
    assert.equal(closed.http, 409);
    assert.equal(submitted.http, 200);
    assert.equal(posts, previous + 1);
    assert.ok(session.paymentId);
  }
});
test("checkout v1: open sessions are bounded and a released slot can be used", async () => {
  const { issue, call } = await checkoutFixture();
  const first = await issue();
  for (let i = 1; i < 100; i++) assert.equal((await issue()).http, 200);
  assert.equal((await issue()).http, 429);
  await call("/" + first.id + "/cancel", {});
  assert.equal((await issue()).http, 200);
});
test("checkout v1: merchant API and payer share the daily reservation budget", async () => {
  const { issue, writer } = await checkoutFixture();
  const page = await issue(),
    before = posts;
  for (let i = 0; i < 2; i++)
    assert.equal(
      (await paymentApi(writer.secret, directOrder(), randomUUID())).status,
      200,
    );
  assert.equal((await payer(page, consent)).http, 429);
  assert.equal((await payer(page)).status, "open");
  assert.equal(posts, before + 2);
});

async function refundApi(secret, body, key, url = "refunds") {
  const res = await fetch(base + "/v1/merchant/" + url, {
    method: body ? "POST" : "GET",
    headers: {
      Authorization: "Bearer " + secret,
      "Content-Type": "application/json",
      ...(key ? { "Idempotency-Key": key } : {}),
    },
    body: JSON.stringify(body),
  });
  return {
    ...(await res.json()),
    http: res.status,
    replayed: res.headers.get("Idempotency-Replayed"),
  };
}
function adyenEvent(f, auth, p) {
  function event(
    code,
    external,
    ref = p.id,
    amount = 199,
    success = "true",
    original = auth,
  ) {
    const fields = [
      external,
      original,
      f.storeId,
      ref,
      amount,
      "EUR",
      code,
      success,
    ];
    const signature = createHmac("sha256", Buffer.from(f.webhookSecret, "hex"))
      .update(fields.join(":"))
      .digest("base64");
    return {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        live: "true",
        notificationItems: [
          {
            NotificationRequestItem: {
              eventCode: code,
              success,
              pspReference: external,
              originalReference: original,
              merchantReference: ref,
              amount: { value: amount, currency: "EUR" },
              merchantAccountCode: f.storeId,
              eventDate: new Date().toISOString(),
              additionalData: {
                hmacSignature: signature,
                paymentLinkId: f.state.last.id,
              },
            },
          },
        ],
      }),
    };
  }
  return event;
}
async function refundable(ctx, adyen = false, subscribe = false) {
  const { tenant: t } = await routed(ctx);
  if (subscribe) await activate(t);
  canRefund.add(t);
  const admin = await enrollMachine(t);
  const { secret } = await admin(issueLive(["read", "payments", "refunds"]));
  assert.ok(secret);
  const settings = {
    action: "settings",
    enabled: true,
    version: 0,
    subscribe,
    destinationVersion: subscribe ? 1 : null,
    consent: true,
  };
  const change = (body) => admin(body, token, "refunds");
  assert.deepEqual(await change(settings), { ok: true });
  if (adyen) hosted[0].state.probeDown = 503;
  const p = (await paymentApi(secret, cardOrder(), randomUUID())).result;
  const f = hosted[adyen ? 1 : 0];
  assert.equal(p.provider, f.provider);
  const fx = (f.state.refunds = { sent: [], keys: [] });
  ctx.after(() => {
    delete f.state.refunds;
  });
  f.paid();
  const client = hostedClient(t, f);
  const auth = randomUUID().replaceAll("-", "").slice(0, 16).toUpperCase();
  const event = adyenEvent(f, auth, p);
  if (adyen)
    assert.equal(
      await client.notify(event("AUTHORISATION", auth, p.id, 199, "true", "")),
      200,
    );
  else assert.equal(await client.notify(f.notification()), 200);
  await runtime.reconcile();
  const view = () => request(t, undefined, token, "refunds");
  const input = (amount) => ({
    reference: "ret-" + randomUUID(),
    paymentId: p.id,
    currency: "EUR",
    amount,
    reason: "requested_by_customer",
  });
  const balance = () =>
    refundApi(
      secret,
      undefined,
      undefined,
      "payments/" + p.id + "/refund-balance",
    );
  const send = (data, key = randomUUID()) => refundApi(secret, data, key);
  const get = (id) => refundApi(secret, undefined, undefined, "refunds/" + id);
  const capture = () => client.notify(event("CAPTURE", "XYZ1234567890123"));
  return {
    p,
    fx,
    t,
    f,
    admin,
    secret,
    settings,
    change,
    view,
    input,
    balance,
    send,
    get,
    capture,
    event,
    notify: client.notify,
    auth,
  };
}
test("live refunds: concurrent identical submissions reserve once, exact remainder, pagination and independent audit", async (ctx) => {
  const { p, fx, send, input, balance, view, get, secret } =
    await refundable(ctx);
  assert.equal((await balance()).remaining, 199);
  const i = input(70),
    key = randomUUID();
  const replies = await Promise.all(
    Array.from({ length: 5 }, () => send(i, key)),
  );
  // A replay may observe the reservation before the winning request returns.
  const origin = replies.find((r) => r.replayed === "false");
  assert.equal(origin?.status, "succeeded");
  assert(replies.every((r) => ["unknown", "succeeded"].includes(r.status)));
  assert.equal(new Set(replies.map((r) => r.id)).size, 1);
  assert.equal(replies.filter((r) => r.replayed === "false").length, 1);
  assert.deepEqual(fx.keys, [replies[0].id]);
  assert.equal(fx.sent[0].charge, "ch_1234");
  assert.equal(fx.sent[0].metadata.payrako_id, p.id);
  assert.equal(
    (await send({ ...i, amount: 71 }, key)).code,
    "idempotency_conflict",
  );
  assert.equal((await send(i)).code, "idempotency_conflict");
  assert.equal((await balance()).remaining, 129);
  assert.equal((await send(input(130))).code, "refund_amount");
  const full = await send(input());
  assert.equal(full.amount, 129);
  assert.equal((await get(full.id)).status, "succeeded");
  assert.equal((await balance()).blocked, "complete");
  assert.equal((await send(input(1))).code, "refund_complete");
  assert.equal(fx.sent.length, 2);
  assert.equal((await view()).history.data.length, 2);
  const page = await refundApi(
    secret,
    undefined,
    null,
    "refunds?limit=1&paymentId=" + p.id,
  );
  assert.equal(page.data[0].id, full.id);
  assert.equal(
    (
      await refundApi(
        secret,
        undefined,
        null,
        "refunds?after=" + page.nextCursor,
      )
    ).data[0].id,
    replies[0].id,
  );
  assert.equal((await paymentGet(secret, p.id)).status, "confirmed");
});
test("live refunds: lost Stripe response never releases funds, repeated delivery is read only across restart", async (ctx) => {
  const { fx, t, send, input, balance, get } = await refundable(ctx);
  fx.timeout = true;
  const key = randomUUID(),
    i = input(120);
  const r = await send(i, key);
  assert.equal(r.status, "unknown");
  assert.equal((await balance()).reserved, 120);
  assert.equal((await send(input(3))).code, "refund_pending");
  await app.close();
  await start(activeKeys);
  assert.equal((await send(i, key)).id, r.id);
  await pool.query("UPDATE live_refunds SET next_check=now() WHERE tenant=$1", [
    t,
  ]);
  await Promise.all([runtime.reconcile(), runtime.reconcile()]);
  assert.equal((await get(r.id)).status, "succeeded");
  assert.equal(fx.sent.length, 1);
  assert.equal((await balance()).remaining, 79);
});
test("live refunds: original currency, provider mismatch, disputes, permission, isolation and pause", async (ctx) => {
  const { fx, t, admin, send, input, secret, change, settings, p } =
    await refundable(ctx);
  const body = input(50);
  assert.equal(
    (await send({ ...body, currency: "USD" })).code,
    "refund_currency",
  );
  assert.equal((await send({ ...body, amount: 0 })).http, 400);
  assert.equal((await send({ ...body, provider: "adyen" })).http, 400);
  assert.equal((await refundApi(secret, body)).code, "idempotency_required");

  assert.equal(
    (await request(t, undefined, viewer, "refunds")).code,
    "forbidden",
  );
  const read = await admin(issueLive());
  assert.equal((await refundApi(read.secret, body, randomUUID())).http, 403);
  fx.dispute = true;
  assert.equal((await send(body)).code, "refund_unverified");
  fx.dispute = false;
  fx.external = 2;
  assert.equal((await send(body)).code, "refund_unverified");
  assert.deepEqual(await change({ ...settings, enabled: false, version: 1 }), {
    ok: true,
  });
  assert.equal((await send(body)).code, "refund_disabled");
  const b = await merchant();
  canRefund.add(b);
  const issue = await enrollMachine(b);
  const k = await issue(issueLive(["read", "refunds"]));
  assert.equal(
    (
      await refundApi(
        k.secret,
        undefined,
        undefined,
        "payments/" + p.id + "/refund-balance",
      )
    ).http,
    404,
  );
  assert.equal(fx.sent.length, 0);
});
test("live refunds: Adyen capture requires signed evidence, async refund, late failure and duplicate events", async (ctx) => {
  const { fx, notify, event, capture, balance, send, input, get, auth } =
    await refundable(ctx, true);
  assert.equal((await send(input())).code, "refund_capture_required");
  const fake = event("CAPTURE", "BAD1234567890123");
  assert.equal(
    await notify({
      ...fake,
      body: fake.body.replace('"value":199', '"value":188'),
    }),
    401,
  );
  assert.equal((await balance()).blocked, "capture_required");
  assert.equal(await capture(), 200);
  const r = await send(input(90));
  assert.equal(r.status, "pending", JSON.stringify(r));
  assert.equal(fx.sent[0].paymentPspReference, auth);
  assert.equal(fx.sent[0].reference, r.id);
  const proof = (code) => event(code, fx.sent[0].pspReference, r.id, 90);
  assert.equal(await notify(proof("REFUND")), 200);
  assert.equal((await get(r.id)).status, "accepted");
  assert.equal((await balance()).remaining, 109);
  await notify(proof("REFUND_FAILED"));
  await notify(proof("REFUND"));
  assert.equal((await get(r.id)).status, "failed");
  assert.equal((await balance()).remaining, 199);
  assert.equal(fx.sent.length, 1);
});
test("live refunds: signed Adyen reversal wins over a delayed response, no fallback", async (ctx) => {
  const { notify, capture, event, fx, input, send, balance } = await refundable(
    ctx,
    true,
  );
  await capture();
  fx.before = async (row) => {
    await notify(
      event("REFUNDED_REVERSED", row.pspReference, row.reference, 199),
    );
    await notify(event("REFUND", row.pspReference, row.reference, 199));
  };
  const r = await send(input());
  assert.equal(r.status, "reversed");
  assert.equal((await balance()).refunded, 0);
  assert.equal(fx.sent.length, 1);
});

test("live refunds: one winner for competing intents, stale dashboard and no duplicate cross-channel", async (ctx) => {
  const { p, t, fx, input, send, change, balance } = await refundable(ctx);
  const cmd = {
    action: "submit",
    key: randomUUID(),
    expected: p.amount,
    input: input(130),
    consent: true,
  };
  assert.equal(
    (await request(t, { ...cmd, password }, token, "refunds")).code,
    "factor_required",
  );
  assert.equal((await change({ ...cmd, expected: 120 })).code, "stale_version");
  const result = await Promise.all([send(input(130)), change(cmd)]);
  assert.equal(result.filter((r) => r.status === "succeeded").length, 1);
  assert.equal(fx.keys.length, 1);
  assert.equal((await balance()).remaining, 69);
  assert.equal(
    (await change({ ...cmd, key: randomUUID(), input: input(50) })).code,
    "stale_version",
  );
});
test("live refunds: authenticated webhook outbox snapshots every revision and survives delivery retries", async (ctx) => {
  const { input, send, t } = await refundable(ctx, false, true);
  const r = await send(input(65));
  assert.equal(r.status, "succeeded");
  const q = await pool.query(
    "SELECT * FROM live_deliveries WHERE tenant=$1 AND refund_id=$2",
    [t, r.id],
  );
  assert.equal(q.rowCount, 2);
  for (let n = 0; n < 6; n++) await runtime.deliver();
  const history = shipments
    .filter((x) => x.event.tenant === t && x.event.type === "refund.updated")
    .map((x) => x.event.data)
    .sort((a, b) => a.revision - b.revision);
  assert.deepEqual(
    history.map((x) => [x.revision, x.status, x.amount]),
    [
      [1, "unknown", 65],
      [2, "succeeded", 65],
    ],
  );
  assert(
    history.every(
      (x) =>
        x.id === r.id &&
        x.paymentId === r.paymentId &&
        !x.original &&
        !x.external,
    ),
  );
});
test("live refunds: grant revoked during provider read cannot send, no chargeback substitution", async (ctx) => {
  const { admin, fx, input, send, secret, t } = await refundable(ctx);
  const id = (await keyView(t)).keys[0].id;
  fx.probe = async () => {
    delete fx.probe;
    assert.deepEqual(await admin({ action: "revoke", id, version: 1 }), {
      ok: true,
    });
  };
  assert.equal((await send(input(90))).http, 401);
  assert.equal((await refundApi(secret)).http, 401);
  assert.equal(fx.sent.length, 0);
});
test("live refunds: no provider call or reservation if delivery outbox insert fails", async (ctx) => {
  const { input, send, fx, balance } = await refundable(ctx, false, true);
  await pool.query(
    "ALTER TABLE live_deliveries ADD CONSTRAINT reject_refund_event CHECK(refund_id IS NULL) NOT VALID",
  );
  try {
    assert.equal((await send(input(25))).code, "internal_error");
  } finally {
    await pool.query(
      "ALTER TABLE live_deliveries DROP CONSTRAINT reject_refund_event",
    );
  }
  assert.equal(fx.sent.length, 0);
  assert.equal((await balance()).remaining, 199);
});
test("live refunds: verified failure frees funds, daily limit and exact retries after closure", async (ctx) => {
  const { input, send, fx, balance } = await refundable(ctx);
  fx.status = "failed";
  const i = input(55),
    k = randomUUID();
  const r = await send(i, k);
  assert.equal(r.status, "failed");
  assert.equal((await balance()).remaining, 199);
  fx.status = "succeeded";
  for (let n = 0; n < 4; n++)
    assert.equal((await send(input(5))).status, "succeeded");
  assert.equal((await send(input(2))).code, "quota_exhausted");
  assert.equal((await send(i, k)).id, r.id);
  assert.equal(fx.sent.length, 5);
});
test("live refunds: no synthetic refund on Jèko direct even with granted credentials", async () => {
  const t = await merchant();
  await setup(t);
  canRefund.add(t);
  const admin = await enrollMachine(t);
  const { secret } = await admin(issueLive(["read", "payments", "refunds"]));
  await admin(
    {
      action: "settings",
      enabled: true,
      version: 0,
      subscribe: false,
      destinationVersion: null,
      consent: true,
    },
    token,
    "refunds",
  );
  const p = (await paymentApi(secret, directOrder(), randomUUID())).result;
  await webhook(last, t);
  const n = posts;
  const r = await refundApi(
    secret,
    {
      reference: randomUUID(),
      paymentId: p.id,
      currency: "XOF",
      reason: "requested_by_customer",
    },
    randomUUID(),
  );
  assert.equal(r.code, "refund_unsupported");
  assert.equal(n, posts);
});

test("live refunds: revocation in flight preserves the result but denies the response", async (ctx) => {
  const { admin, fx, input, send, t, view } = await refundable(ctx);
  const id = (await keyView(t)).keys[0].id;
  fx.before = async () => {
    await admin({ action: "revoke", id, version: 1 });
  };
  assert.equal((await send(input(60))).http, 401);
  assert.equal((await view()).history.data[0].status, "succeeded");
  assert.equal(fx.sent.length, 1);
});
test("live refunds: Adyen receipt with original order arriving before refund response requires matching processor ID", async (ctx) => {
  const { p, fx, notify, capture, event, send, input, balance } =
    await refundable(ctx, true);
  await capture();
  fx.before = async (row) => {
    await notify(event("REFUND", row.pspReference, p.id, 60));
  };
  const r = await send(input(60));
  assert.equal(r.status, "accepted");
  assert.equal((await balance()).remaining, 139);
  delete fx.before;
  fx.http = 422;
  const ambiguous = await send(input(70));
  assert.equal(ambiguous.status, "unknown");
  assert.equal((await balance()).reserved, 70);
  assert.equal((await send(input(10))).code, "refund_pending");
});
test("live refunds: Stripe signals require an authenticated read, retried on outage even after success", async (ctx) => {
  const { fx, f, t, notify, input, send, get, balance } = await refundable(ctx);
  const r = await send(input(50));
  assert.equal(r.status, "succeeded");
  const body = JSON.stringify({
    id: "evt_" + randomUUID(),
    object: "event",
    livemode: true,
    type: "refund.failed",
    data: { object: { ...fx.sent[0], status: "failed" } },
  });
  const now = Math.floor(Date.now() / 1000);
  const sig = createHmac("sha256", f.webhookSecret)
    .update(now + "." + body)
    .digest("hex");
  const headers = {
    "Content-Type": "application/json",
    "Stripe-Signature": "t=" + now + ",v1=" + sig,
  };
  assert.equal(await notify({ headers, body: body + " " }), 401);
  assert.equal(await notify({ headers, body }), 200);
  fx.readDown = true;
  await runtime.reconcile();
  assert.equal((await get(r.id)).status, "succeeded");
  fx.readDown = false;
  fx.sent[0].status = "failed";
  const pending = await pool.query(
    "UPDATE live_refunds SET next_check=now() WHERE tenant=$1 AND next_check IS NOT NULL",
    [t],
  );
  assert.equal(pending.rowCount, 1);
  await runtime.reconcile();
  assert.equal((await get(r.id)).status, "failed");
  assert.equal((await balance()).remaining, 199);
  assert.equal(fx.sent.length, 1);
});

const acceptDispute = { revision: 1, action: "accept", consent: true };
const defendDispute = {
  revision: 1,
  action: "defend",
  consent: true,
  reasonCode: "evidence",
  message: "Signed for by the buyer",
};
const disputeFile = Buffer.from(
  "%PDF-1.4\nsynthetic non-customer fixture\n%%EOF",
).toString("base64");
async function challenged(ctx, adyen = false, subscribe = false) {
  const parent = await refundable(ctx, adyen, subscribe);
  const { f, t, event, p, notify, admin } = parent;
  const external = adyen
    ? randomUUID().replaceAll("-", "").slice(0, 16)
    : "dp_" + randomUUID().replaceAll("-", "");
  const d = {
    external,
    sent: [],
    files: [],
    status: "needs_response",
    due: Math.floor(Date.now() / 1000) + 7200,
  };
  const object = () => ({
    object: "dispute",
    id: d.external,
    amount: 99,
    currency: "eur",
    charge: "ch_1234",
    livemode: true,
    status: d.status,
    reason: "fraudulent",
    payment_intent: "pi_1234",
    evidence_details: {
      due_by: d.due,
      has_evidence: !!d.staged,
      past_due: false,
      submission_count: 0,
    },
  });
  const notice = (
    type = adyen ? "NOTIFICATION_OF_CHARGEBACK" : "charge.dispute.created",
    amount = 99,
  ) => {
    if (adyen) return event(type, d.external, p.id, amount);
    const body = JSON.stringify({
      object: "event",
      type,
      id: "evt_" + randomUUID(),
      livemode: true,
      data: { object: { ...object(), amount } },
    });
    const now = Math.floor(Date.now() / 1000);
    return {
      body,
      headers: {
        "Content-Type": "application/json",
        "Stripe-Signature":
          "t=" +
          now +
          ",v1=" +
          createHmac("sha256", f.webhookSecret)
            .update(now + "." + body)
            .digest("hex"),
      },
    };
  };
  f.state.disputes = async (url, init) => {
    if (adyen) {
      assert.equal(url.origin, "https://ca-live.adyen.com");
      assert.equal(init.headers["X-API-Key"], f.keys.apiKey);
      const data = JSON.parse(init.body),
        method = url.pathname.split("/").at(-1);
      assert.equal(data.merchantAccountCode, f.storeId);
      assert.equal(data.disputePspReference, d.external);
      const result = { disputeServiceResult: { success: !d.fail } };
      if (method === "retrieveApplicableDefenseReasons")
        return Response.json({
          ...result,
          defenseReasons: [
            {
              defenseReasonCode: "GoodsProvided",
              satisfied: d.files.length > 0 && !d.incomplete,
              defenseDocumentTypes: [
                {
                  defenseDocumentTypeCode: "DeliveryConfirmation",
                  requirementLevel: "Required",
                  available: d.files.length > 0,
                },
              ],
            },
          ],
        });
      if (method === "supplyDefenseDocument")
        d.files.push(...data.defenseDocuments);
      else {
        d.sent.push({ method, data });
        if (d.before) await d.before();
        if (d.timeout) throw Error("timeout");
      }
      return Response.json(result);
    }
    assert.equal(init.headers.Authorization, "Bearer " + f.keys.apiKey);
    if (url.pathname === "/v1/files") {
      assert.equal(url.origin, "https://files.stripe.com");
      assert.equal(init.body.get("purpose"), "dispute_evidence");
      d.files.push(init.body.get("file").type);
      return Response.json({
        object: "file",
        id: "file_example",
        purpose: "dispute_evidence",
      });
    }
    assert.equal(url.origin, "https://api.stripe.com");
    if (init.method === "GET") {
      if (d.down) throw Error("outage");
      if (url.searchParams.has("payment_intent"))
        return Response.json({
          object: "list",
          has_more: false,
          data: [
            {
              ...f.state.last,
              payment_intent: "pi_1234",
              id: d.wrong ? "cs_live_123456789" : f.state.last.id,
            },
          ],
        });
      if (d.probe) await d.probe();
      return Response.json({
        ...object(),
        charge: {
          id: "ch_1234",
          object: "charge",
          payment_intent: "pi_1234",
          livemode: true,
          paid: true,
          captured: true,
          amount_captured: 199,
          currency: "eur",
        },
      });
    }
    d.sent.push({
      path: url.pathname,
      key: init.headers["Idempotency-Key"],
      form: Object.fromEntries(new URLSearchParams(init.body)),
    });
    if (d.before) await d.before();
    if (d.fail) return Response.json({}, { status: 400 });
    d.status = url.pathname.endsWith("close") ? "lost" : "under_review";
    if (d.timeout) throw Error("timeout");
    return Response.json(object());
  };
  ctx.after(() => {
    delete f.state.disputes;
  });
  canDispute.add(t);
  const key = await admin(issueLive(["read", "disputes"]));
  assert.ok(key.secret);
  const settings = {
    action: "settings",
    enabled: true,
    version: 0,
    consent: true,
    subscribe,
    destinationVersion: subscribe ? 1 : null,
  };
  const change = (cmd) => admin(cmd, token, "disputes");
  assert.deepEqual(await change(settings), { ok: true });
  const api = (suffix = "", body, k) =>
    refundApi(key.secret, body, k, "disputes" + suffix);
  const signal = async (...args) => {
    assert.equal(await notify(notice(...args)), 200);
    await runtime.reconcile();
  };
  const open = async () => {
    await signal();
    const list = await api();
    assert.equal(list.http, 200);
    assert.equal(list.data.length, 1);
    return list.data[0];
  };
  const send = (id, cmd, k = randomUUID()) =>
    api("/" + id + "/respond", cmd, k);
  const panel = () => request(t, undefined, token, "disputes");
  return {
    ...parent,
    d,
    key,
    panel,
    notice,
    signal,
    api,
    open,
    send,
    settings,
    change,
  };
}
test("live disputes: verified Stripe parent, signed ingress, partial exposure, hold, revision history and immutable signed outbox", async (ctx) => {
  const { t, p, panel, notify, notice, api, balance, secret } =
    await challenged(ctx, false, true);
  const n = notice();
  assert.equal(await notify({ ...n, body: n.body + " " }), 401);
  assert.equal((await panel()).open, 0);
  assert.equal(await notify(n), 200);
  assert.equal(await notify(n), 200);
  await Promise.all([runtime.reconcile(), runtime.reconcile()]);
  const view = await panel();
  assert.equal(view.open, 1);
  assert.equal(view.urgent, 1);
  const r = view.data[0];
  assert.equal(r.paymentId, p.id);
  assert.equal(r.amount, 99);
  assert.equal(r.revision, 1);
  assert.equal((await balance()).blocked, "review");
  assert.equal((await api("?paymentId=" + p.id + "&limit=1")).data[0].id, r.id);
  assert.equal((await api("/" + r.id)).history.length, 1);
  assert.equal(
    (await refundApi(secret, undefined, undefined, "disputes")).http,
    403,
  );
  assert.equal(
    (await request(t, undefined, viewer, "disputes")).code,
    "forbidden",
  );
  for (let i = 0; i < 8; i++) await runtime.deliver();
  const delivered = shipments.filter(
    (x) => x.event.tenant === t && x.event.type === "dispute.updated",
  );
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].event.data.id, r.id);
  assert(!delivered[0].body.includes("dp_"));
});
test("live disputes: one Stripe defense with ephemeral evidence across concurrent retries", async (ctx) => {
  const { open, api, d, send, t } = await challenged(ctx);
  const r = await open();
  assert.equal((await api("/" + r.id + "/requirements")).text, true);
  const cmd = {
    ...defendDispute,
    documents: [{ type: "uncategorized_file", content: disputeFile }],
  };
  const k = randomUUID();
  const results = await Promise.all(
    Array.from({ length: 4 }, () => send(r.id, cmd, k)),
  );
  assert.deepEqual(
    results.map((x) => x.http),
    [200, 200, 200, 200],
  );
  assert.equal(results.filter((x) => x.replayed === "false").length, 1);
  assert.equal(d.sent.length, 1);
  assert.deepEqual(d.files, ["application/pdf"]);
  assert.equal(d.sent[0].form.submit, "true");
  assert.equal(d.sent[0].form["evidence[uncategorized_file]"], "file_example");
  assert.equal((await api("/" + r.id)).status, "under_review");
  assert.equal(
    (await send(r.id, acceptDispute, k)).code,
    "idempotency_conflict",
  );
  const db = await pool.query(
    "SELECT * FROM live_dispute_actions WHERE tenant=$1",
    [t],
  );
  for (const value of [disputeFile, k, cmd.message])
    assert(!JSON.stringify(db.rows).includes(value));
});
test("live disputes: Adyen options, required files, submission, reversal and later second debit win over duplicates", async (ctx) => {
  const { open, d, api, send, signal, capture, balance } = await challenged(
    ctx,
    true,
  );
  await capture();
  const r = await open();
  assert.equal(
    (await api("/" + r.id + "/requirements")).strategies[0].code,
    "GoodsProvided",
  );
  const cmd = {
    action: "defend",
    revision: 1,
    consent: true,
    reasonCode: "GoodsProvided",
  };
  assert.equal((await send(r.id, cmd)).code, "invalid_evidence");
  const oversizedPdf = Buffer.from(
    "%PDF-1.7" + " ".repeat(2000000) + "%%EOF",
  ).toString("base64");
  assert.equal(
    (
      await send(r.id, {
        ...cmd,
        documents: [{ type: "DeliveryConfirmation", content: oversizedPdf }],
      })
    ).code,
    "invalid_evidence",
  );
  assert.equal(d.files.length, 0);
  assert.equal(
    (
      await send(r.id, {
        ...cmd,
        documents: [{ type: "Receipt", content: disputeFile }],
      })
    ).code,
    "invalid_evidence",
  );
  assert.equal(
    (
      await send(r.id, {
        ...cmd,
        documents: [{ type: "DeliveryConfirmation", content: disputeFile }],
      })
    ).response,
    "sent",
  );
  assert.equal(d.sent[0].method, "defendDispute");
  assert.equal(d.files.length, 1);
  await signal("CHARGEBACK_REVERSED");
  await signal("CHARGEBACK");
  const current = () => api("/" + r.id);
  assert.equal((await current()).status, "reversed");
  assert.equal((await current()).funds, "reinstated");
  assert.equal((await balance()).blocked, "review");
  await signal("SECOND_CHARGEBACK");
  await signal("CHARGEBACK_REVERSED");
  assert.equal((await current()).status, "lost");
  assert.equal((await current()).funds, "withdrawn");
  assert.equal(d.sent.length, 1);
});

test("live disputes: accept closes only the original Stripe dispute without a refund", async (ctx) => {
  const { open, send, d, balance, fx, api } = await challenged(ctx);
  const r = await open(),
    k = randomUUID();
  const ack = await send(r.id, acceptDispute, k);
  assert.equal(ack.status, "lost");
  assert.equal(ack.response, "sent");
  assert.equal(d.sent[0].path, "/v1/disputes/" + d.external + "/close");
  assert.equal((await send(r.id, acceptDispute, k)).replayed, "true");
  assert.equal((await api("/" + r.id)).history.length, 3);
  assert.equal((await balance()).blocked, "review");
  assert.equal(fx.sent.length, 0);
  assert.equal(d.sent.length, 1);
});
test("live disputes: provisional Adyen reversal still holds funds until a signed win", async (ctx) => {
  const { open, api, signal, capture, balance } = await challenged(ctx, true);
  await capture();
  const r = await open();
  await signal("CHARGEBACK");
  await signal("CHARGEBACK_REVERSED");
  assert.equal((await balance()).blocked, "review");
  await signal("ISSUER_RESPONSE_TIMEFRAME_EXPIRED");
  assert.equal((await api("/" + r.id)).status, "won");
  assert.equal((await balance()).blocked, null);
});
test("live disputes: Adyen refuses an incomplete defense after staging a file, never calls defend", async (ctx) => {
  const { open, d, send } = await challenged(ctx, true);
  const r = await open();
  d.incomplete = true;
  const cmd = {
    action: "defend",
    revision: 1,
    consent: true,
    reasonCode: "GoodsProvided",
    documents: [{ type: "DeliveryConfirmation", content: disputeFile }],
  };
  assert.equal((await send(r.id, cmd)).response, "failed");
  assert.equal(d.files.length, 1);
  assert.equal(d.sent.length, 0);
});
test("live disputes: lost response survives restart without dispatch and verified Stripe outcome wins", async (ctx) => {
  const { open, d, send, signal, api } = await challenged(ctx);
  const r = await open(),
    k = randomUUID();
  d.timeout = true;
  const ack = await send(r.id, defendDispute, k);
  assert.equal(ack.response, "unknown");
  await app.close();
  await start(activeKeys);
  assert.equal((await send(r.id, defendDispute, k)).replayed, "true");
  assert.equal(
    (await send(r.id, { ...acceptDispute, revision: 2 })).code,
    "invalid_dispute_state",
  );
  d.status = "won";
  await signal("charge.dispute.closed");
  assert.equal((await api("/" + r.id)).status, "won");
  assert.equal(d.sent.length, 1);
});
test("live disputes: manager MFA, isolated tenant, idempotency and no permission inherited from payment keys", async (ctx) => {
  const { open, t, api, send, change, d, settings } = await challenged(ctx);
  const r = await open();
  assert.equal(
    (await send(r.id, acceptDispute, "")).code,
    "idempotency_required",
  );
  const b = await merchant(),
    other = await enrollMachine(b);
  assert.equal(
    (await other(issueLive(["read", "disputes"]))).code,
    "invalid_request",
  );
  canDispute.add(b);
  const key = await other(issueLive(["read", "disputes"]));
  assert.equal(
    (await refundApi(key.secret, undefined, undefined, "disputes/" + r.id))
      .http,
    404,
  );
  assert.equal((await api("?status=won")).data.length, 0);
  const cmd = {
    action: "respond",
    id: r.id,
    input: acceptDispute,
    key: randomUUID(),
  };
  assert.equal(
    (await request(t, { ...cmd, password }, token, "disputes")).code,
    "factor_required",
  );
  assert.equal(
    (await send(r.id, { ...acceptDispute, consent: false })).code,
    "invalid_request",
  );
  assert.equal(
    (await send(r.id, { ...acceptDispute, revision: 3 })).code,
    "stale_version",
  );
  assert.equal(
    (
      await send(r.id, {
        ...defendDispute,
        documents: [
          { content: "bm90LWFucGljdHVyZQ==", type: "uncategorized_file" },
        ],
      })
    ).code,
    "invalid_request",
  );
  assert.equal(d.sent.length, 0);
  const fresh = await enrollMachine(t);
  assert.equal(
    (await fresh(settings, token, "disputes")).code,
    "stale_version",
  );
  assert.equal(
    (
      await fresh(
        { ...settings, version: 1, enabled: false },
        token,
        "disputes",
      )
    ).ok,
    true,
  );
  assert.equal((await send(r.id, acceptDispute)).code, "dispute_disabled");
});
test("live disputes: stale issuer state, staged evidence and expiry prevent a close", async (ctx) => {
  const { open, send, d, signal, api } = await challenged(ctx);
  d.status = "warning_needs_response";
  const r = await open();
  assert.equal(r.status, "inquiry");
  assert.equal(
    (await send(r.id, acceptDispute)).code,
    "invalid_dispute_action",
  );
  d.staged = true;
  assert.equal((await send(r.id, defendDispute)).code, "dispute_unverified");
  d.staged = false;
  d.status = "needs_response";
  d.due = 1;
  await signal("charge.dispute.updated");
  const next = await api("/" + r.id);
  assert.equal(
    (await send(r.id, { ...acceptDispute, revision: next.revision })).code,
    "dispute_expired",
  );
  assert.equal(d.sent.length, 0);
});
test("live disputes: receipt mismatches stay unlinked, same-account recovery after retry", async (ctx) => {
  const { d, t, signal, panel } = await challenged(ctx);
  d.wrong = true;
  await signal();
  assert.equal((await panel()).unmatched, 1);
  assert.equal((await panel()).data.length, 0);
  d.wrong = false;
  await pool.query(
    "UPDATE live_dispute_inbox SET next_check=now() WHERE tenant=$1",
    [t],
  );
  await runtime.reconcile();
  assert.equal((await panel()).open, 1);
  assert.equal((await panel()).unmatched, 0);
});
test("live disputes: revocation during a read prevents sending or exposing decision data", async (ctx) => {
  const { d, open, send, admin, key } = await challenged(ctx);
  const r = await open();
  d.probe = async () => {
    delete d.probe;
    await admin({ action: "revoke", id: key.id, version: 1 });
  };
  assert.equal((await send(r.id, acceptDispute)).http, 401);
  assert.equal(d.sent.length, 0);
});
test("live disputes: Adyen successful acceptance never overwrites a newer signed loss", async (ctx) => {
  const { d, open, send, signal } = await challenged(ctx, true);
  const r = await open();
  d.before = async () => signal("SECOND_CHARGEBACK");
  const ack = await send(r.id, acceptDispute);
  assert.equal(ack.status, "lost");
  assert.equal(d.sent[0].method, "acceptDispute");
  assert.equal(d.sent.length, 1);
});
test("live disputes: signed funds events remain independent of issuer outcome and chargebacks block refunds", async (ctx) => {
  const { d, open, signal, api, balance, notify, notice } =
    await challenged(ctx);
  const r = await open();
  await signal("charge.dispute.funds_withdrawn");
  assert.equal((await api("/" + r.id)).funds, "withdrawn");
  d.status = "won";
  await signal("charge.dispute.funds_reinstated");
  assert.equal((await api("/" + r.id)).funds, "reinstated");
  assert.equal((await balance()).blocked, null);
  await notify(notice("charge.dispute.updated", 150));
  assert.equal((await balance()).blocked, "review");
  await runtime.reconcile();
  assert.equal((await api("/" + r.id)).status, "review");
});
test("live disputes: failed outbox write prevents sending and rolls back the reservation", async (ctx) => {
  const { d, open, send, api } = await challenged(ctx, false, true);
  const r = await open();
  await pool.query(
    "ALTER TABLE live_deliveries ADD CONSTRAINT reject_dispute_event CHECK(dispute_id IS NULL) NOT VALID",
  );
  try {
    assert.equal((await send(r.id, acceptDispute)).http, 500);
  } finally {
    await pool.query(
      "ALTER TABLE live_deliveries DROP CONSTRAINT reject_dispute_event",
    );
  }
  assert.equal(d.sent.length, 0);
  assert.equal((await api("/" + r.id)).revision, 1);
});

// Merchant-owned subscriptions, synthetic PSP transport, real HTTP and PostgreSQL.
const consent15 = {
  action: "approve",
  consent: true,
  revision: 1,
  termsVersion: 1,
};
const change15 = (s, action) => ({
  action,
  consent: true,
  revision: s.revision,
});
async function recurringFixture(
  ctx,
  provider = "stripe",
  subscribe = false,
  withChannel = false,
) {
  const adyen = provider === "adyen";
  const { tenant: t } = await routed(ctx, null);
  if (provider === "jeko") await setup(t);
  const receiver = subscribe ? await activate(t) : undefined;
  const channel = withChannel
    ? await enrollActive(t, withChannel === "sms" ? smsRoute() : emailRoute())
    : undefined;
  canSubscribe.add(t);
  const admin = await enrollMachine(t);
  const key = await admin(issueLive(["read", "subscriptions"]));
  assert.ok(key.secret);
  const panel = (body) => request(t, body, token, "subscriptions");
  const settings = {
    action: "settings",
    consent: true,
    enabled: true,
    version: 0,
    subscribe,
    destinationVersion: subscribe ? 1 : null,
  };
  const configure = (cmd) => admin(cmd, token, "subscriptions");
  assert.deepEqual(await configure(settings), { ok: true });
  const api = (suffix = "", body, requestKey = randomUUID()) =>
    refundApi(key.secret, body, requestKey, "subscriptions" + suffix);
  const input = {
    provider,
    reference: "Plan-" + randomUUID(),
    method: "hosted",
    amount: 199,
    currency: "EUR",
    cadence: "month",
    ...(provider === "jeko"
      ? { method: "wave", amount: 100, currency: "XOF" }
      : {}),
  };
  const f = hosted[adyen ? 1 : 0],
    notify = hostedClient(t, f).notify;
  const fx = {
    debits: [],
    token: "pm_" + randomUUID().replaceAll("-", ""),
    customer: "cus_" + randomUUID().replaceAll("-", ""),
    remote: new Map(),
  };
  f.state.billing = async (url, init) => {
    if (url.pathname.endsWith("/storedPaymentMethods")) {
      assert.equal(
        url.searchParams.get("shopperReference"),
        f.state.last.reference,
      );
      assert.equal(url.searchParams.get("merchantAccount"), f.storeId);
      return Response.json({
        storedPaymentMethods: fx.missing
          ? []
          : [
              {
                id: fx.token,
                type: "scheme",
                supportedRecurringProcessingModels: ["Subscription"],
              },
            ],
      });
    }
    if (init.method === "GET")
      return Response.json(fx.remote.get(url.pathname.split("/").at(-1)) ?? {});
    const body = adyen
      ? JSON.parse(init.body)
      : Object.fromEntries(new URLSearchParams(init.body));
    const attempt = init.headers["Idempotency-Key"];
    fx.debits.push({ body, attempt });
    if (fx.onSend) await fx.onSend();
    if (fx.decline) return Response.json({}, { status: 402 });
    if (adyen)
      return Response.json({
        pspReference: "ABC1234567891012",
        merchantReference: body.reference,
        resultCode: "Authorised",
      });
    const intent = {
      id: "pi_" + randomUUID().replaceAll("-", ""),
      object: "payment_intent",
      livemode: true,
      amount: Number(body.amount),
      amount_received: Number(body.amount),
      currency: "eur",
      status: "succeeded",
      metadata: {
        payrako_id: body["metadata[payrako_id]"],
        payrako_attempt: body["metadata[payrako_attempt]"],
        payrako_renewal: body["metadata[payrako_renewal]"],
        payrako_account: body["metadata[payrako_account]"],
      },
    };
    fx.remote.set(intent.id, intent);
    if (fx.timeout) throw Error("lost");
    return Response.json(intent);
  };
  ctx.after(() => {
    delete f.state.billing;
    delete f.state.enrollment;
  });
  const payer = async (link, body) => {
    const res = await fetch(base + "/v1/checkout/subscription", {
      method: body ? "POST" : "GET",
      headers: {
        Authorization: "Bearer " + link.split("#")[1],
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    return { ...(await res.json()), http: res.status };
  };
  const get = (id) => api("/" + id);
  const wake = async (id, due = false) => {
    await pool.query(
      "UPDATE live_subscriptions SET wake_at=now()" +
        (due ? ",next_due=now()" : "") +
        " WHERE tenant=$1 AND id=$2",
      [t, id],
    );
  };
  const finish = async (s) => {
    f.paid();
    if (!adyen)
      Object.assign(f.state.last, {
        customer: fx.customer,
        payment_intent: {
          id: "pi_first",
          object: "payment_intent",
          livemode: true,
          status: "succeeded",
          currency: "eur",
          amount_received: f.state.last.amount_total,
          setup_future_usage: fx.missing ? null : "off_session",
          customer: fx.customer,
          payment_method: fx.token,
        },
      });
    assert.equal(await notify(f.notification()), 200);
    await runtime.reconcile();
    await wake(s.id);
    await runtime.subscriptions.poll();
    return get(s.id);
  };
  const start = async (values = {}) => {
    const s = await api("", { ...input, ...values });
    assert.equal(s.http, 200, JSON.stringify({ code: s.code }));
    assert.equal((await payer(s.url, consent15)).status, "processing");
    return { ...(await finish(s)), url: s.url };
  };
  return {
    t,
    key,
    admin,
    panel,
    configure,
    settings,
    channel,
    api,
    payer,
    get,
    input,
    start,
    finish,
    fx,
    f,
    notify,
    wake,
    receiver,
  };
}

test("live subscriptions: Stripe enrollment requires consent, single reservation on races, encrypted mandate and one off-session renewal", async (ctx) => {
  const { t, api, payer, get, input, finish, fx, f, wake } =
    await recurringFixture(ctx);
  const idempotency = randomUUID(),
    s = await api("", { ...input, cycles: 2 }, idempotency);
  assert.equal(s.http, 200, s.code);
  assert.equal(
    (await api("", { ...input, cycles: 2 }, idempotency)).url,
    s.url,
  );
  assert.equal(
    (await api("", { ...input, amount: 299 }, idempotency)).code,
    "idempotency_conflict",
  );
  assert.equal((await get(s.id)).url, undefined);
  assert.equal((await payer(s.url)).canPay, true);
  assert.equal(
    (await payer(s.url, { ...consent15, consent: false })).http,
    400,
  );
  const results = await Promise.all(
    Array.from({ length: 4 }, () => payer(s.url, consent15)),
  );
  assert.equal(results[0].status, "processing", results[0].code);
  assert.equal(new Set(results.map((x) => x.paymentId)).size, 1);
  assert.equal(
    f.state.enrollment["payment_intent_data[setup_future_usage]"],
    "off_session",
  );
  assert.equal(f.state.enrollment.customer_creation, "always");
  const live = await finish(s);
  assert.equal(
    live.status,
    "active",
    JSON.stringify({ code: live.code, reason: live.reason }),
  );
  assert.equal(live.paid, 1);
  assert.equal(live.payments.length, 1);
  assert(live.payments[0].approvedAt);
  const saved = await pool.query(
    "SELECT * FROM live_subscriptions WHERE tenant=$1",
    [t],
  );
  assert.ok(saved.rows[0].mandate);
  for (const secret of [fx.token, fx.customer, s.url])
    assert(!JSON.stringify([saved.rows, live]).includes(secret));
  await wake(s.id, true);
  await Promise.all(
    Array.from({ length: 4 }, () => runtime.subscriptions.poll()),
  );
  const last = await get(s.id);
  assert.equal(fx.debits.length, 1);
  assert.equal(fx.debits[0].body.payment_method, fx.token);
  assert.equal(fx.debits[0].body.off_session, "true");
  assert.equal(fx.debits[0].body.customer, fx.customer);
  assert.equal(last.status, "completed");
  assert.equal(last.paid, 2);
  assert.equal(last.payments[0].kind, "renewal");
  assert.equal(last.nextDue, null);
  assert.equal(
    (
      await pool.query(
        "SELECT mandate FROM live_subscriptions WHERE tenant=$1",
        [t],
      )
    ).rows[0].mandate,
    null,
  );
});
test("live subscriptions: Adyen token tied to first enrollment and signed authorization settles only one renewal", async (ctx) => {
  const { start, wake, get, fx, f, notify } = await recurringFixture(
    ctx,
    "adyen",
  );
  const s = await start();
  assert.equal(s.status, "active", s.reason);
  assert.equal(f.state.enrollment.storePaymentMethodMode, "enabled");
  assert.equal(f.state.enrollment.recurringProcessingModel, "Subscription");
  await wake(s.id, true);
  await runtime.subscriptions.poll();
  const pending = await get(s.id);
  assert.equal(pending.status, "processing");
  const { body } = fx.debits[0];
  assert.equal(body.shopperReference, s.paymentId);
  assert.equal(body.paymentMethod.storedPaymentMethodId, fx.token);
  assert.equal(body.shopperInteraction, "ContAuth");
  const proof = f.notification({
    reference: pending.paymentId,
    amount: body.amount,
    pspReference: "ABC1234567891012",
  });
  assert.equal(await notify(proof), 200);
  assert.equal(await notify(proof), 200);
  await wake(s.id);
  await runtime.subscriptions.poll();
  assert.equal((await get(s.id)).paid, 2);
  assert.equal(fx.debits.length, 1);
});

test("live subscriptions: UTC cadence preserves anchors and skips missed renewals", async () => {
  const { nextDate } =
    await import("../dist/modules/subscriptions/domain/live.js");
  const anchor = new Date("2024-01-31T15:57:22.999Z");
  const next = nextDate(anchor, "month", anchor);
  assert.equal(next.toISOString(), "2024-02-29T15:57:22.999Z");
  assert.equal(
    nextDate(anchor, "month", next).toISOString(),
    "2024-03-31T15:57:22.999Z",
  );
  assert.equal(
    nextDate(next, "year", next).toISOString(),
    "2025-02-28T15:57:22.999Z",
  );
  assert.equal(
    nextDate(next, "year", new Date("2027-04-01")).toISOString(),
    "2028-02-29T15:57:22.999Z",
  );
  assert.equal(
    nextDate(anchor, "week", new Date("2024-02-28T15:57:23Z")).toISOString(),
    "2024-03-06T15:57:22.999Z",
  );
});
test("live subscriptions: pause, revision check, resume, cancellation, key reuse and removal of stored payment method", async (ctx) => {
  const { t, api, start, fx } = await recurringFixture(ctx);
  const first = await start(),
    path = "/" + first.id + "/change",
    key = randomUUID();
  const paused = await api(path, change15(first, "pause"), key);
  assert.equal(paused.status, "paused");
  assert.equal(paused.nextDue, null);
  assert.equal(
    (await api(path, change15(first, "pause"), key)).replayed,
    "true",
  );
  assert.equal(
    (await api(path, change15(first, "cancel"), key)).code,
    "idempotency_conflict",
  );
  assert.equal(
    (await api(path, change15(first, "resume"))).code,
    "stale_version",
  );
  const active = await api(path, change15(paused, "resume"));
  assert.equal(active.status, "active");
  assert(Date.parse(active.nextDue) > Date.now());
  const end = await api(path, change15(active, "cancel"));
  assert.equal(end.status, "cancelled");
  assert.equal(
    (await api(path, change15(end, "resume"))).code,
    "invalid_subscription_state",
  );
  assert.equal(
    (
      await pool.query(
        "SELECT mandate FROM live_subscriptions WHERE tenant=$1",
        [t],
      )
    ).rows[0].mandate,
    null,
  );
  assert.equal(fx.debits.length, 0);
});
test("live subscriptions: lost response is never retried, signed Stripe wake-up plus GET recovers the renewal", async (ctx) => {
  const { start, fx, wake, notify, get, f } = await recurringFixture(ctx);
  const s = await start();
  fx.timeout = true;
  await wake(s.id, true);
  await runtime.subscriptions.poll();
  for (let i = 0; i < 2; i++) {
    await wake(s.id);
    await runtime.subscriptions.poll();
  }
  assert.equal(fx.debits.length, 1);
  assert.equal((await get(s.id)).status, "processing");
  const data = [...fx.remote.values()][0];
  const body = JSON.stringify({
    object: "event",
    id: "evt_" + randomUUID(),
    livemode: true,
    type: "payment_intent.succeeded",
    data: { object: data },
  });
  const now = Math.floor(Date.now() / 1000);
  const sig = createHmac("sha256", f.webhookSecret)
    .update(now + "." + body)
    .digest("hex");
  assert.equal(
    await notify({
      headers: {
        "Content-Type": "application/json",
        "Stripe-Signature": "t=" + now + ",v1=" + sig,
      },
      body,
    }),
    200,
  );
  await runtime.reconcile();
  await wake(s.id);
  await runtime.subscriptions.poll();
  assert.equal((await get(s.id)).paid, 2);
  assert.equal(fx.debits.length, 1);
});
test("live subscriptions: declined renewal needs payer approval and never automatically retries", async (ctx) => {
  const { start, fx, wake, get } = await recurringFixture(ctx);
  const s = await start();
  fx.decline = true;
  await wake(s.id, true);
  await runtime.subscriptions.poll();
  const failed = await get(s.id);
  assert.equal(failed.status, "past_due");
  assert.equal(failed.paid, 1);
  await runtime.subscriptions.poll();
  assert.equal(fx.debits.length, 1);
});
test("live subscriptions: payer can revoke consent during dispatch, late results cannot restart the agreement", async (ctx) => {
  const { start, fx, wake, payer, get } = await recurringFixture(ctx);
  const s = await start();
  fx.onSend = async () => {
    const processing = await payer(s.url);
    assert.equal(processing.status, "processing");
    await payer(s.url, {
      ...consent15,
      action: "cancel",
      revision: processing.revision,
    });
  };
  await wake(s.id, true);
  await runtime.subscriptions.poll();
  const stopped = await get(s.id);
  assert.equal(stopped.status, "cancelled");
  assert.equal(stopped.payments[0].status, "confirmed");
  assert.equal((await payer(s.url)).canPay, false);
  assert.equal(fx.debits.length, 1);
});
test("live subscriptions: no token means no automatic debit, lookup can recover without paying twice", async (ctx) => {
  const { start, fx, wake, get } = await recurringFixture(ctx, "adyen");
  fx.missing = true;
  const s = await start();
  assert.equal(s.status, "review");
  assert.equal(s.reason, "mandate_unverified");
  fx.missing = false;
  await wake(s.id);
  await runtime.subscriptions.poll();
  const active = await get(s.id);
  assert.equal(active.status, "active");
  assert.equal(active.paid, 1);
  assert.equal(fx.debits.length, 0);
});
test("live subscriptions: Jèko requests direct payer confirmation on every cycle with no stored phone", async (ctx) => {
  const { t, api, input, payer, wake, get } = await recurringFixture(
    ctx,
    "jeko",
  );
  const s = await api("", input);
  const prior = posts;
  assert.equal((await payer(s.url, consent15)).code, "invalid_phone");
  const c = { ...consent15, phone: "2250700000000" };
  const pending = await payer(s.url, c);
  assert.equal(pending.status, "processing", pending.code);
  assert.equal(pending.automatic, false);
  assert.equal(await webhook(last, t), 200);
  await wake(s.id);
  await runtime.subscriptions.poll();
  assert.equal((await get(s.id)).status, "active");
  await wake(s.id, true);
  await runtime.subscriptions.poll();
  const due = await payer(s.url);
  assert.equal(due.status, "due");
  assert.equal(posts, prior + 1);
  assert.equal((await payer(s.url, c)).code, "stale_version");
  await payer(s.url, { ...c, revision: due.revision });
  assert.equal(posts, prior + 2);
  assert(!JSON.stringify(await get(s.id)).includes(c.phone));
});
test("live subscriptions: expired links, tampering and key revocation cannot authorize an enrollment", async (ctx) => {
  const { t, key, api, input, payer, f } = await recurringFixture(ctx);
  const s = await api("", input);
  assert.equal((await payer(s.url + "x")).http, 410);
  await pool.query(
    "UPDATE live_api_keys SET revoked_at=now() WHERE tenant=$1 AND id=$2",
    [t, key.id],
  );
  assert.equal((await payer(s.url, consent15)).code, "link_unavailable");
  await pool.query(
    "UPDATE live_subscriptions SET expires_at=now(),wake_at=now() WHERE tenant=$1",
    [t],
  );
  await runtime.subscriptions.poll();
  assert.equal((await payer(s.url)).status, "expired");
  assert(!f.state.enrollment);
});
test("live subscriptions: subscriptions grant, manager MFA, cross-tenant isolation and filtered pages", async (ctx) => {
  const { t, admin, api, input } = await recurringFixture(ctx);
  const writer = await admin(issueLive());
  assert.equal(
    (await refundApi(writer.secret, undefined, undefined, "subscriptions"))
      .http,
    403,
  );
  const s = await api("", input);
  assert.equal(
    (
      await request(
        t,
        { action: "link", id: s.id, password },
        token,
        "subscriptions",
      )
    ).code,
    "factor_required",
  );
  assert.equal(
    (await request(t, undefined, viewer, "subscriptions")).code,
    "forbidden",
  );
  const two = await api("", { ...input, reference: "another-plan" });
  const page = await api("?limit=1&status=pending");
  assert.equal(page.data[0].id, two.id);
  assert.equal((await api("?after=" + page.nextCursor)).data[0].id, s.id);
  const foreign = await merchant();
  canSubscribe.add(foreign);
  const other = await enrollMachine(foreign);
  const reader = await other(issueLive(["read", "subscriptions"]));
  assert.equal(
    (
      await refundApi(
        reader.secret,
        undefined,
        undefined,
        "subscriptions/" + s.id,
      )
    ).http,
    404,
  );
});
test("live subscriptions: operator gate stops further admissions", async (ctx) => {
  const { t, start, wake, get, fx } = await recurringFixture(ctx);
  const s = await start();
  canSubscribe.delete(t);
  await wake(s.id, true);
  await runtime.subscriptions.poll();
  assert.equal((await get(s.id)).status, "paused");
  assert.equal(fx.debits.length, 0);
});
test("live subscriptions: verified subscription updates contain only immutable public snapshots", async (ctx) => {
  const { t, start, fx, receiver } = await recurringFixture(
    ctx,
    "stripe",
    true,
  );
  const s = await start();
  for (let i = 0; i < 10; i++) await runtime.deliver();
  const seen = shipments.filter(
    (x) => x.event.tenant === t && x.event.type === "subscription.updated",
  );
  assert.deepEqual(seen.map((x) => x.event.data.revision).sort(), [1, 2, 3]);
  assert(receiver);
  for (const v of seen)
    for (const secret of [s.url, fx.token, fx.customer])
      assert(!v.body.includes(secret));
});

test("live subscriptions: rewrap preserves renewals, daily limits block a third collection", async (ctx) => {
  const { t, start, wake, get, fx } = await recurringFixture(ctx);
  const s = await start();
  const next = "recurring:" + key();
  try {
    await rotateLive(next + "," + activeKeys);
    assert.equal(await rotateLive(next), 0);
    const {
      rows: [r],
    } = await pool.query(
      "SELECT mandate FROM live_subscriptions WHERE tenant=$1 AND id=$2",
      [t, s.id],
    );
    assert.equal(r.mandate.keyId, "recurring");
    assert(!JSON.stringify(r).includes(fx.token));
  } finally {
    await rotateLive(activeKeys + "," + next);
  }
  for (let i = 0; i < 2; i++) {
    await wake(s.id, true);
    await runtime.subscriptions.poll();
  }
  assert.equal((await get(s.id)).status, "paused");
  assert.equal(fx.debits.length, 1);
});
test("live subscriptions: Stripe renewals can be refunded and matched to chargebacks", async (ctx) => {
  const { t, start, wake, fx, f, admin, notify } = await recurringFixture(ctx);
  canRefund.add(t);
  canDispute.add(t);
  const k = await admin(issueLive(["read", "refunds", "disputes"]));
  await admin(
    {
      action: "settings",
      enabled: true,
      version: 0,
      subscribe: false,
      destinationVersion: null,
      consent: true,
    },
    token,
    "refunds",
  );
  const s = await start();
  await wake(s.id, true);
  await runtime.subscriptions.poll();
  const p = [...fx.remote.values()][0],
    charge = {
      object: "charge",
      id: "ch_1234",
      livemode: true,
      captured: true,
      paid: true,
      disputed: false,
      currency: "eur",
      amount_captured: 199,
      amount_refunded: 0,
      payment_intent: p.id,
    };
  p.latest_charge = charge;
  f.state.refunds = { sent: [], keys: [] };
  ctx.after(() => {
    delete f.state.refunds;
    delete f.state.disputes;
  });
  const input = {
    reference: "return-test",
    amount: 30,
    paymentId: p.metadata.payrako_id,
    currency: "EUR",
    reason: "requested_by_customer",
  };
  const refund = await refundApi(k.secret, input, randomUUID());
  assert.equal(refund.status, "succeeded", refund.code);
  const object = {
    id: "dp_123456",
    charge: charge.id,
    object: "dispute",
    livemode: true,
    amount: 99,
    currency: "eur",
    reason: "fraudulent",
    payment_intent: p.id,
    status: "needs_response",
    evidence_details: {
      due_by: Math.floor(Date.now() / 1000) + 86400,
      has_evidence: false,
      past_due: false,
      submission_count: 0,
    },
  };
  f.state.disputes = async (url) =>
    Response.json(
      url.searchParams.has("payment_intent")
        ? { object: "list", has_more: false, data: [] }
        : { ...object, charge },
    );
  const body = JSON.stringify({
    object: "event",
    id: "evt_" + randomUUID(),
    type: "charge.dispute.created",
    livemode: true,
    data: { object },
  });
  const now = Math.floor(Date.now() / 1000);
  const sig = createHmac("sha256", f.webhookSecret)
    .update(now + "." + body)
    .digest("hex");
  assert.equal(
    await notify({
      headers: {
        "Content-Type": "application/json",
        "Stripe-Signature": "t=" + now + ",v1=" + sig,
      },
      body,
    }),
    200,
  );
  await runtime.reconcile();
  const d = await refundApi(k.secret, undefined, undefined, "disputes");
  assert.equal(d.data[0]?.paymentId, p.metadata.payrako_id);
  assert.equal(
    (
      await refundApi(
        k.secret,
        undefined,
        undefined,
        "payments/" + p.metadata.payrako_id + "/refund-balance",
      )
    ).blocked,
    "review",
  );
});

test("live subscriptions: the console and machine API share the same UTC payment budget", async (ctx) => {
  const { admin, api, input, payer, t } = await recurringFixture(ctx);
  const create = (reference) =>
    admin(
      {
        key: randomUUID(),
        action: "create",
        input: { ...input, reference },
        consent: true,
      },
      token,
      "subscriptions",
    );
  const first = await create("console-1");
  const second = await api("", input);
  const third = await create("console-2");
  assert.equal((await payer(first.url, consent15)).status, "processing");
  assert.equal((await payer(second.url, consent15)).status, "processing");
  assert.equal((await payer(third.url, consent15)).code, "quota_exhausted");
  assert.equal((await keyView(t)).usedToday, 2);
  assert.equal((await api("/" + first.id)).http, 404);
});
test("live subscriptions: a former manager cannot leave an unapproved link ready for enrollment", async (ctx) => {
  const { t, admin, input, payer } = await recurringFixture(ctx);
  const s = await admin(
    { action: "create", key: randomUUID(), input, consent: true },
    token,
    "subscriptions",
  );
  assert.equal((await payer(s.url)).canPay, true);
  await pool.query(
    "UPDATE organizations SET owner_id=$2 WHERE id=(SELECT organization FROM merchant_profiles WHERE tenant=$1)",
    [t, reader],
  );
  assert.equal((await payer(s.url)).canPay, false);
  assert.equal((await payer(s.url, consent15)).code, "link_unavailable");
});
test("live subscriptions: renewed API credentials can manage an established agreement without double billing", async (ctx) => {
  const { t, admin, key, start, fx, wake } = await recurringFixture(ctx);
  const s = await start();
  await pool.query(
    "UPDATE live_api_keys SET revoked_at=now() WHERE tenant=$1 AND id=$2",
    [t, key.id],
  );
  const replacement = await admin(issueLive(["read", "subscriptions"]));
  await wake(s.id, true);
  await runtime.subscriptions.poll();
  assert.equal(fx.debits.length, 1);
  const current = await refundApi(
    replacement.secret,
    undefined,
    undefined,
    "subscriptions/" + s.id,
  );
  assert.equal(current.paid, 2);
  assert.equal(
    (
      await refundApi(
        replacement.secret,
        { action: "cancel", revision: current.revision, consent: true },
        randomUUID(),
        "subscriptions/" + s.id + "/change",
      )
    ).status,
    "cancelled",
  );
});

const customer16 = {
  name: "Studio Démo",
  address: "Adresse factice",
  taxId: "EXEMPLE",
};
async function billingFixture(
  ctx,
  channel = false,
  provider = "stripe",
  subscribe = false,
) {
  const f = await recurringFixture(ctx, provider, subscribe, channel),
    { t, admin } = f;
  canBill.add(t);
  const profile = {
    company: "Maison Démo",
    address: "Abidjan",
    registration: "DEMO",
    locale: "fr",
    channelId: f.channel?.id ?? null,
    days: channel ? [1, 3, 7] : [],
  };
  const settings = {
    action: "settings",
    version: 0,
    enabled: true,
    consent: true,
    profile,
  };
  assert.deepEqual(await admin(settings, token, "billing"), { ok: true });
  const key = await admin(issueLive(["read", "subscriptions", "billing"]));
  assert.ok(key.secret, key.code);
  const api = (suffix = "", body, idem = randomUUID()) =>
    refundApi(key.secret, body, idem, "billing" + suffix);
  const write = (action, input, idem) => api("", { action, input }, idem);
  const result = await write("product", { name: "Atelier", code: "atelier" });
  assert.equal(result.http, 200, result.code);
  const product = result.product;
  const price = {
    productId: product.id,
    name: "Équipe",
    code: "team",
    cadence: "month",
    currency: f.input.currency,
    amount: f.input.amount,
    taxBps: 2000,
    trialDays: 0,
  };
  const plan = async (p = {}) => {
    const r = await write("plan", { ...price, ...p });
    assert.equal(r.http, 200, r.code);
    return r.plan;
  };
  const sale = (p, customer = customer16) => ({
    planId: p.id,
    customer,
    provider,
    method: f.input.method,
    reference: randomUUID(),
  });
  const invoice = (id, path = "") => api("/invoices/" + id + path);
  return {
    ...f,
    api,
    write,
    product,
    price,
    plan,
    sale,
    invoice,
    settings,
    server: key,
  };
}
test("live billing: signed rounding, non-positive credits and calendar boundary", async () => {
  const { delta, totals, offer } =
    await import("../dist/modules/billing/domain/billing.js");
  for (const sign of [1, -1])
    assert.equal(
      delta(500, 500 + sign * 101, new Date(0), new Date(200), new Date(100)),
      51 * sign,
    );
  assert.deepEqual(totals(199, -19, 2000), {
    amount: 199,
    adjustment: -19,
    total: 180,
    tax: 30,
    taxBps: 2000,
    net: 150,
  });
  const terms = {
      status: "active",
      revision: 2,
      paid: 1,
      nextDue: new Date(1000),
    },
    p = { id: "a", amount: 999, cadence: "month", currency: "EUR" },
    q = { ...p, id: "b", amount: 100 };
  assert.throws(
    () =>
      offer(
        "a",
        terms,
        p,
        q,
        { mode: "prorate", revision: 2 },
        new Date(0),
        new Date(100),
      ),
    /proration_limit/,
  );
  assert.equal(
    offer(
      "a",
      terms,
      p,
      q,
      { mode: "next_cycle", revision: 2 },
      new Date(0),
      new Date(100),
    ).total,
    100,
  );
});
test("live billing: issue once, enforce access, stable private PDF, archived catalog and void", async (ctx) => {
  const {
    t,
    admin,
    key,
    write,
    plan,
    sale,
    api,
    invoice,
    payer,
    settings,
    finish,
  } = await billingFixture(ctx);
  assert.equal(
    (await refundApi(key.secret, undefined, undefined, "billing")).http,
    403,
  );
  const p = await plan({ cadence: "once" }),
    input = sale(p),
    idem = randomUUID();
  const [a, b] = await Promise.all([
    write("enroll", input, idem),
    write("enroll", input, idem),
  ]);
  assert.equal(a.http, 200, a.code);
  assert.equal(a.url, b.url);
  assert.ok(a.url);
  assert.notEqual(a.replayed, b.replayed);
  assert.equal(
    (
      await write(
        "enroll",
        { ...input, customer: { ...customer16, name: "Other" } },
        idem,
      )
    ).code,
    "idempotency_conflict",
  );
  const second = await write("enroll", sale(p));
  const list = await api("/invoices?limit=1");
  assert.equal(list.data.length, 1);
  assert.ok(list.nextCursor);
  const i = (await api("/invoices?after=" + list.nextCursor)).data[0];
  assert.equal(i.subscriptionId, a.id);
  assert.equal(i.total, 199);
  assert.equal(i.tax, 33);
  const download = (link) =>
    fetch(base + "/v1/checkout/subscription/invoices/" + i.id, {
      headers: { Authorization: "Bearer " + link.split("#")[1] },
    });
  assert.equal((await download(second.url)).status, 404);
  const doc = await (await download(a.url)).json();
  assert.equal(
    Buffer.from(doc.base64, "base64").subarray(0, 5).toString(),
    "%PDF-",
  );
  assert.equal((await write("archive", { kind: "plan", id: p.id })).http, 200);
  assert.equal((await write("enroll", sale(p))).code, "plan_archived");
  assert.equal(
    (await payer(second.url, { ...consent15, action: "cancel" })).billing
      .invoices[0].status,
    "void",
  );
  assert.equal((await payer(a.url)).automatic, false);
  assert.equal((await payer(a.url, consent15)).status, "processing");
  assert.equal((await finish(a)).status, "completed");
  assert.equal((await invoice(i.id)).invoice.status, "paid");
  assert.deepEqual(
    await admin(
      {
        ...settings,
        version: 1,
        profile: { ...settings.profile, company: "Updated" },
      },
      token,
      "billing",
    ),
    { ok: true },
  );
  assert.equal((await invoice(i.id, "/pdf")).base64, doc.base64);
  assert.ok(
    !JSON.stringify(
      (await pool.query("SELECT * FROM billing_accounts WHERE tenant=$1", [t]))
        .rows,
    ).includes(customer16.name),
  );
  assert.equal((await api()).plans[0].archived, true);
});
test("live billing: trial without charge, explicit first approval, consent and prorated Stripe renewal exactly once", async (ctx) => {
  const { t, plan, sale, write, api, finish, payer, wake, fx } =
    await billingFixture(ctx);
  const p = await plan({ trialDays: 14 }),
    next = await plan({ amount: 249, name: "Pro", code: "pro" });
  const link = await write("enroll", sale(p));
  assert.equal((await payer(link.url, consent15)).code, "invalid_trial");
  const trial = await payer(link.url, { ...consent15, action: "trial" });
  assert.equal(trial.status, "active");
  assert.ok(trial.billing.trialUntil);
  assert.equal((await api("/invoices")).data.length, 0);
  assert.equal(
    (await pool.query("SELECT 1 FROM live_collections WHERE tenant=$1", [t]))
      .rowCount,
    0,
  );
  await wake(link.id, true);
  await runtime.subscriptions.poll();
  const due = await payer(link.url);
  assert.equal(due.status, "due");
  assert.equal(due.billing.invoices[0].status, "open");
  assert.equal(
    (await payer(link.url, { ...consent15, revision: due.revision })).status,
    "processing",
  );
  const s = await finish(link);
  const change = {
    subscriptionId: s.id,
    revision: s.revision,
    mode: "prorate",
    planId: next.id,
  };
  const proposed = await write("quote", change);
  assert.equal(proposed.http, 200, proposed.code);
  const q = proposed.quote;
  assert.equal(q.adjustment, 50);
  assert.equal(q.total, 299);
  assert.equal((await payer(link.url)).amount, 199);
  const consent = {
    ...consent15,
    action: "accept_price",
    revision: s.revision,
    proposalId: q.id,
  };
  assert.equal(
    (await payer(link.url, { ...consent, proposalId: randomUUID() })).code,
    "offer_expired",
  );
  const accepted = await payer(link.url, consent);
  assert.equal(accepted.billing.total, q.total);
  assert.equal(fx.debits.length, 0);
  assert.equal((await payer(link.url, consent)).code, "stale_version");
  await wake(s.id, true);
  await Promise.all([
    runtime.subscriptions.poll(),
    runtime.subscriptions.poll(),
  ]);
  assert.equal(fx.debits.length, 1);
  assert.equal(Number(fx.debits[0].body.amount), 299);
  assert.equal((await payer(link.url)).billing.total, 249);
  // Simulate the next UTC quota day without changing the two-payment ceiling.
  await pool.query(
    "UPDATE live_api_requests SET created_at=created_at-interval '1 day' WHERE tenant=$1",
    [t],
  );
  await wake(s.id, true);
  await runtime.subscriptions.poll();
  assert.equal(Number(fx.debits[1].body.amount), 249);
  assert.deepEqual(
    (await api("/invoices")).data.map((i) => i.total),
    [249, 299, 199],
  );
});
test("live billing: opt-in reminders, coalescing, ambiguous acceptance, cancellation and no new charge", async (ctx) => {
  const { t, plan, sale, write, payer, api, invoice } = await billingFixture(
    ctx,
    true,
  );
  const p = await plan(),
    email = "client@example.org";
  const a = await write(
    "enroll",
    sale(p, { ...customer16, email, notify: true }),
  );
  const b = await write("enroll", sale(p));
  const rows = (await api("/invoices")).data,
    i = rows.find((r) => r.subscriptionId === a.id);
  assert.equal(
    (await invoice(rows.find((r) => r.subscriptionId === b.id).id)).reminders
      .length,
    0,
  );
  assert.equal((await invoice(i.id)).reminders.length, 3);
  await pool.query(
    "UPDATE billing_reminders SET due_at=now() WHERE tenant=$1 AND days<7",
    [t],
  );
  providerStatus = 0;
  const n = noticeRequests.length;
  try {
    await Promise.all([runtime.billing.poll(), runtime.billing.poll()]);
  } finally {
    providerStatus = 200;
  }
  assert.equal(noticeRequests.length, n + 1);
  const body = noticeRequests.at(-1).body;
  assert.ok(
    body.includes(email) &&
      body.includes(i.number) &&
      !body.includes("sub_live_"),
  );
  await runtime.billing.poll();
  assert.equal(noticeRequests.length, n + 1);
  await payer(a.url, { ...consent15, action: "cancel" });
  assert.deepEqual(
    (await invoice(i.id)).reminders.map((r) => r.state),
    ["cancelled", "uncertain", "cancelled"],
  );
  assert.equal(
    (await pool.query("SELECT 1 FROM live_collections WHERE tenant=$1", [t]))
      .rowCount,
    0,
  );
});

test("live billing: Adyen authorization stays distinct from capture and cannot fund a credit", async (ctx) => {
  const { payer, finish, api, write, sale, plan } = await billingFixture(
    ctx,
    false,
    "adyen",
  );
  const a = await write("enroll", sale(await plan()));
  assert.equal((await payer(a.url, consent15)).status, "processing");
  const s = await finish(a);
  assert.equal(s.status, "active");
  const i = (await api("/invoices")).data[0];
  assert.equal(i.status, "authorized");
  const next = await plan({ code: "lower", amount: 175 });
  const input = {
    subscriptionId: s.id,
    planId: next.id,
    revision: s.revision,
    mode: "prorate",
  };
  assert.equal((await write("quote", input)).code, "billing_conflict");
});
test("live billing: Jèko XOF next cycle is open and requires a fresh decision", async (ctx) => {
  const { t, plan, sale, write, api, payer, wake } = await billingFixture(
    ctx,
    false,
    "jeko",
  );
  const s = await write("enroll", sale(await plan()));
  const before = posts;
  const c = { ...consent15, phone: "2250700000000" };
  assert.equal((await payer(s.url, c)).status, "processing");
  assert.equal(await webhook(last, t), 200);
  await wake(s.id);
  await runtime.subscriptions.poll();
  await wake(s.id, true);
  await runtime.subscriptions.poll();
  const list = (await api("/invoices")).data;
  assert.deepEqual(
    list.map((i) => [i.currency, i.total, i.status]),
    [
      ["XOF", 100, "open"],
      ["XOF", 100, "paid"],
    ],
  );
  assert.equal(posts, before + 1);
  assert.equal((await payer(s.url)).status, "due");
});
test("live billing: customer can stop reminders without cancelling and stale offers cannot overwrite consent", async (ctx) => {
  const { t, write, sale, plan, payer, api, invoice, finish } =
    await billingFixture(ctx, true);
  const link = await write(
    "enroll",
    sale(await plan(), {
      ...customer16,
      notify: true,
      email: "demo@example.org",
    }),
  );
  assert.equal((await payer(link.url)).billing.reminders, true);
  const stop = await payer(link.url, { ...consent15, action: "unsubscribe" });
  assert.equal(stop.status, "pending");
  assert.equal(stop.billing.reminders, false);
  const item = (await api("/invoices")).data[0];
  assert.ok(
    (await invoice(item.id)).reminders.every((r) => r.state === "cancelled"),
  );
  await payer(link.url, consent15);
  const s = await finish(link);
  const planId = (await plan({ code: "studio", amount: 299 })).id;
  const input = {
    planId,
    mode: "next_cycle",
    subscriptionId: s.id,
    revision: s.revision,
  };
  const { quote } = await write("quote", input);
  const consent = {
    ...consent15,
    action: "accept_price",
    revision: s.revision,
    proposalId: quote.id,
  };
  await pool.query(
    "UPDATE billing_offers SET expires_at=now()-interval '1 second' WHERE tenant=$1",
    [t],
  );
  assert.equal((await payer(link.url, consent)).code, "offer_expired");
  const q = (await write("quote", input)).quote;
  assert.equal(q.total, 299);
  assert.equal(
    (await payer(link.url, { ...consent, proposalId: q.id })).billing.total,
    299,
  );
  assert.equal((await invoice(item.id)).invoice.total, 199);
});

test("live billing: failed renewal and manual recovery reuse one invoice and cancel pending reminders", async (ctx) => {
  const { t, fx, wake, write, plan, sale, api, invoice, finish, payer } =
    await billingFixture(ctx, true);
  const s = await write(
    "enroll",
    sale(await plan(), {
      ...customer16,
      email: "customer@example.org",
      notify: true,
    }),
  );
  await payer(s.url, consent15);
  await finish(s);
  fx.decline = true;
  await wake(s.id, true);
  await runtime.subscriptions.poll();
  const due = await payer(s.url);
  assert.equal(due.status, "past_due");
  const open = (await api("/invoices?status=overdue")).data[0];
  assert.equal(open.cycle, 2);
  await pool.query(
    "UPDATE live_api_requests SET created_at=created_at-interval '1 day' WHERE tenant=$1",
    [t],
  );
  fx.decline = false;
  assert.equal(
    (await payer(s.url, { ...consent15, revision: due.revision })).status,
    "processing",
  );
  await finish(s);
  const settled = await invoice(open.id);
  assert.equal(settled.invoice.status, "paid");
  assert.equal(settled.invoice.number, open.number);
  assert.notEqual(settled.invoice.paymentId, open.paymentId);
  assert.ok(settled.reminders.every((r) => r.state === "cancelled"));
  assert.equal((await api("/invoices")).data.length, 2);
  assert.equal(fx.debits.length, 1);
});
test("live billing: verified SMS sender, customer recipient and shared channel usage", async (ctx) => {
  const f = await billingFixture(ctx, "sms");
  const s = await f.write(
    "enroll",
    f.sale(await f.plan(), {
      ...customer16,
      phone: "+12025550179",
      notify: true,
    }),
  );
  assert.equal(s.http, 200, s.code);
  const { id } = (await f.api("/invoices")).data[0];
  await pool.query(
    "UPDATE billing_reminders SET due_at=now() WHERE tenant=$1 AND days=1",
    [f.t],
  );
  await runtime.billing.poll();
  const { body, url } = noticeRequests.at(-1);
  assert.match(url, /twilio.com/);
  assert.equal(new URLSearchParams(body).get("To"), "+12025550179");
  assert.equal((await f.invoice(id)).reminders[0].state, "sent");
  assert.equal((await channel(f.t, f.channel.id)).used, 1);
});

test("live billing: tenant isolation, key scope, operator stop and no collection from an unconsented address", async (ctx) => {
  const f = await billingFixture(ctx),
    p = await f.plan();
  assert.equal(
    (
      await f.write(
        "enroll",
        f.sale(p, { ...customer16, email: "demo@example.org" }),
      )
    ).code,
    "invalid_reminders",
  );
  const reader = await f.admin(issueLive(["read", "billing"]));
  assert.equal(
    (
      await refundApi(
        reader.secret,
        { action: "enroll", input: f.sale(p) },
        randomUUID(),
        "billing",
      )
    ).http,
    403,
  );
  const link = await f.write("enroll", f.sale(p));
  const i = (await f.api("/invoices")).data[0];
  const other = await merchant();
  canBill.add(other);
  const admin = await enrollMachine(other),
    key = await admin(issueLive(["read", "billing"]));
  for (const suffix of ["", "/pdf"])
    assert.equal(
      (
        await refundApi(
          key.secret,
          undefined,
          undefined,
          "billing/invoices/" + i.id + suffix,
        )
      ).http,
      404,
    );
  canBill.delete(f.t);
  assert.equal((await f.payer(link.url)).canPay, false);
  assert.equal((await f.payer(link.url, consent15)).code, "billing_disabled");
  assert.equal(
    (await pool.query("SELECT 1 FROM live_collections WHERE tenant=$1", [f.t]))
      .rowCount,
    0,
  );
});

const standard17 = {
  country: "FR",
  category: "standard",
  label: "TVA",
  version: 0,
  taxBps: 2000,
  treatment: "taxable",
  enabled: true,
};
async function fiscalFixture(
  ctx,
  channel = false,
  provider = "stripe",
  subscribe = false,
) {
  const f = await billingFixture(ctx, channel, provider, subscribe);
  const k = await f.admin(
    issueLive(["read", "subscriptions", "billing", "fiscal"]),
  );
  assert.ok(k.secret, k.code);
  const issue = (action, input, key = randomUUID()) =>
    refundApi(k.secret, { action, input }, key, "billing");
  const rule = await issue("tax", standard17);
  assert.equal(rule.http, 200, rule.code);
  assert.equal(rule.rule.version, 1);
  const item = (p, overrides = {}) => ({
    planId: p.id,
    quantity: 1,
    pricing: "inclusive",
    category: "standard",
    version: 1,
    ...overrides,
  });
  const basket = (...lines) => ({ country: "FR", lines });
  const credit = (invoice, amount, overrides = {}) => ({
    invoiceId: invoice.id,
    reason: "Retour",
    kind: "before_payment",
    lines: [{ line: 1, amount }],
    expectedCredited: 0,
    ...overrides,
  });
  return { ...f, issue, item, basket, credit, fiscalKey: k };
}
test("fiscal: countries, revisions, revocation, exemption, permission and stale preview", async (ctx) => {
  const { api, write, issue, plan, item, basket, sale, admin } =
    await fiscalFixture(ctx);
  assert.equal((await write("tax", standard17)).http, 403);
  assert.equal(
    (await admin(issueLive(["read", "fiscal"]))).code,
    "invalid_scope",
  );
  assert.equal((await issue("tax", standard17)).code, "stale_version");
  assert.equal(
    (await issue("tax", { ...standard17, country: "ZZ" })).http,
    400,
  );
  assert.equal(
    (
      await issue("tax", {
        ...standard17,
        category: "ex",
        treatment: "exempt",
        taxBps: 0,
      })
    ).code,
    "invalid_tax",
  );
  const p = await plan(),
    lines = basket(item(p, { pricing: "exclusive" }));
  const fr = await api("/preview", lines);
  assert.equal(fr.total, 239, fr.code);
  assert.equal(
    (await api("/preview", basket(item(p, { quantity: 6 })))).code,
    "amount_exceeded",
  );
  assert.equal(
    (await api("/preview", { ...lines, country: "CI" })).code,
    "tax_rule_unavailable",
  );
  const zero = {
    ...standard17,
    country: "CI",
    treatment: "reverse_charge",
    taxBps: 0,
    basis: "Autoliquidation",
  };
  const key = randomUUID(),
    a = await issue("tax", zero, key);
  assert.equal((await issue("tax", zero, key)).rule.id, a.rule.id);
  assert.equal(
    (await issue("tax", { ...zero, enabled: false }, key)).code,
    "idempotency_conflict",
  );
  assert.equal((await api("/preview", { ...lines, country: "CI" })).tax, 0);
  assert.equal(
    (
      await write("enroll", {
        ...sale(p, { name: "Demo", address: "Abidjan" }),
        basket: { ...lines, country: "CI" },
      })
    ).code,
    "invalid_tax",
  );
  assert.equal(
    (await issue("tax", { ...standard17, version: 1, enabled: false })).rule
      .version,
    2,
  );
  assert.equal(
    (await write("enroll", { ...sale(p), basket: lines })).code,
    "tax_rule_unavailable",
  );
  assert.equal((await api()).taxRules.length, 2);
});
test("fiscal: mixed lines use one gross mandate, freeze tax on recurring cycles and reject incompatible plans", async (ctx) => {
  const { api, write, issue, plan, item, basket, sale, payer, finish, wake } =
    await fiscalFixture(ctx);
  const p = await plan(),
    second = await plan({ code: "plus", amount: 100 }),
    once = await plan({ code: "once", cadence: "once" });
  const alt = { ...standard17, category: "reduced", taxBps: 550 };
  await issue("tax", alt);
  const lines = basket(
    item(p, { quantity: 2 }),
    item(second, { pricing: "exclusive", category: "reduced" }),
  );
  const prev = await api("/preview", lines);
  assert.deepEqual([prev.total, prev.tax, prev.net], [504, 72, 432]);
  assert.equal(
    (await api("/preview", basket(item(p), item(once)))).code,
    "incompatible_lines",
  );
  assert.equal(
    (await write("enroll", { ...sale(second), basket: lines })).code,
    "incompatible_lines",
  );
  const a = await write("enroll", { ...sale(p), basket: lines });
  assert.equal(a.http, 200, a.code);
  const view = await payer(a.url);
  assert.equal(view.amount, 504);
  assert.equal(view.billing.breakdown.lines.length, 2);
  await issue("tax", { ...alt, version: 1, taxBps: 900 });
  assert.equal((await payer(a.url, consent15)).status, "processing");
  const done = await finish(a);
  assert.equal(
    (
      await write("quote", {
        subscriptionId: a.id,
        revision: done.revision,
        mode: "next_cycle",
        planId: second.id,
      })
    ).code,
    "incompatible_lines",
  );
  await wake(a.id, true);
  await runtime.subscriptions.poll();
  const all = await api("/invoices");
  assert.equal(all.data.length, 2);
  for (const i of all.data) {
    assert.equal(i.total, 504);
    assert.equal(i.mixedRates, true);
    assert.equal(i.breakdown.lines[1].taxBps, 550);
  }
});
test("fiscal: serialize partial credits, invalidate checkout, collect net once and link the private PDF", async (ctx) => {
  const { api, write, plan, issue, credit, sale, invoice, payer, finish, t } =
    await fiscalFixture(ctx);
  const p = await plan({ cadence: "once" }),
    a = await write("enroll", sale(p));
  const i = (await api("/invoices")).data[0],
    before = await invoice(i.id, "/pdf");
  const key = randomUUID(),
    input = credit(i, 50);
  assert.equal((await write("credit", input)).http, 403);
  const notes = await Promise.all([
    issue("credit", input, key),
    issue("credit", input, key),
  ]);
  assert.equal(notes[0].http, 200, notes[0].code);
  const n = notes[0].creditNote;
  assert.equal(n.id, notes[1].creditNote.id);
  assert.equal(n.tax, 8);
  assert.equal((await issue("credit", input)).code, "credit_conflict");
  assert.equal((await invoice(i.id)).lines[0].remaining, 149);
  assert.equal((await payer(a.url, consent15)).code, "stale_version");
  const view = await payer(a.url);
  assert.equal(view.billing.total, 149);
  assert.equal((await invoice(i.id)).invoice.amountDue, 149);
  assert.equal(view.billing.invoices[0].creditNotes[0].id, n.id);
  const suffix = "/credit-notes/" + n.id,
    doc = await invoice(i.id, suffix + "/pdf");
  assert.equal(doc.filename, n.number + ".pdf");
  assert.equal((await invoice(i.id, suffix)).total, 50);
  assert.notEqual(doc.base64, before.base64);
  const privatePdf = async (link) =>
    fetch(base + "/v1/checkout/subscription/invoices/" + i.id + suffix, {
      headers: { Authorization: "Bearer " + link.url.split("#")[1] },
    });
  assert.equal((await (await privatePdf(a)).json()).base64, doc.base64);
  assert.equal((await privatePdf(await write("enroll", sale(p)))).status, 404);
  assert.equal(
    (await payer(a.url, { ...consent15, revision: view.revision })).status,
    "processing",
  );
  assert.equal(
    (await issue("credit", credit(i, 10, { expectedCredited: 50 }))).code,
    "credit_conflict",
  );
  assert.equal((await finish(a)).status, "completed");
  const paid = await invoice(i.id);
  assert.equal(paid.invoice.status, "paid");
  assert.equal(paid.invoice.amountDue, 0);
  assert.equal(
    (
      await pool.query(
        "SELECT amount FROM live_collections WHERE tenant=$1 AND id=$2",
        [t, paid.invoice.paymentId],
      )
    ).rows[0].amount,
    149,
  );
  const after = credit(i, 149, { expectedCredited: 50, kind: "after_payment" });
  const last = await issue("credit", after);
  assert.equal(last.http, 200, last.code);
  assert.equal(last.creditNote.tax + n.tax, i.tax);
  assert.equal((await invoice(i.id)).invoice.balance, 0);
  assert.equal((await invoice(i.id, "/pdf")).base64, before.base64);
  assert.equal(
    (await pool.query("SELECT * FROM live_collections WHERE tenant=$1", [t]))
      .rowCount,
    1,
  );
});
test("fiscal: full unpaid credit requires closure, rejects over-credit and stops queued reminders", async (ctx) => {
  const { api, write, plan, issue, credit, sale, invoice, payer } =
    await fiscalFixture(ctx, true);
  const p = await plan(),
    a = await write(
      "enroll",
      sale(p, { ...customer16, email: "pay@example.org", notify: true }),
    ),
    i = (await api("/invoices")).data[0];
  assert.equal((await issue("credit", credit(i, 200))).code, "credit_limit");
  assert.equal((await issue("credit", credit(i, 198))).code, "credit_limit");
  assert.equal((await issue("credit", credit(i, 199))).code, "close_required");
  assert.equal(
    (await issue("credit", credit(i, 199, { closeAgreement: true }))).http,
    200,
  );
  const detail = await invoice(i.id);
  assert.equal(detail.invoice.balance, 0);
  assert.equal(detail.reminders.length, 3);
  assert.ok(detail.reminders.every((r) => r.state === "cancelled"));
  const view = await payer(a.url);
  assert.equal(view.canPay, false);
  assert.equal(view.status, "cancelled");
});

test("fiscal: race two different credits on a mixed invoice, preserve line ceilings and tax residuals", async (ctx) => {
  const { api, write, plan, issue, credit, sale, invoice, item, basket } =
    await fiscalFixture(ctx);
  const p = await plan();
  const b = basket(item(p, { quantity: 2 }), item(p, { pricing: "exclusive" }));
  const a = await write("enroll", { ...sale(p), basket: b });
  const i = (await api("/invoices")).data[0];
  const first = credit(i, 100);
  const pair = await Promise.all([
    issue("credit", first),
    issue("credit", first),
  ]);
  assert.deepEqual(pair.map((r) => r.http).sort(), [200, 409]);
  assert.equal(
    (await issue("credit", credit(i, 299, { expectedCredited: 100 }))).code,
    "credit_limit",
  );
  const next = credit(i, 298, { expectedCredited: 100, closeAgreement: true });
  next.lines.push({ line: 2, amount: 239 });
  assert.equal((await issue("credit", next)).http, 200);
  const result = await invoice(i.id);
  assert.equal(result.invoice.subscriptionId, a.id);
  assert.equal(result.invoice.balance, 0);
  assert.equal(result.lines[1].creditedTax, 40);
  assert.equal(result.lines[0].creditedTax, 66);
  assert.equal(
    result.creditNotes.reduce((n, x) => n + x.tax, 0),
    i.tax,
  );
  assert.equal(
    (await invoice(i.id, "/credit-notes/" + randomUUID() + "/pdf")).http,
    404,
  );
});
test("fiscal: XOF, exemption, caps, invalid quantities, mixed currency and duplicate lines", async (ctx) => {
  const { api, write, plan, issue, credit, sale, item, basket } =
    await fiscalFixture(ctx, false, "jeko");
  const p = await plan(),
    other = await plan({ code: "other", currency: "EUR" });
  const exempt = {
    ...standard17,
    country: "CI",
    category: "books",
    taxBps: 0,
    treatment: "exempt",
    basis: "Démonstration",
  };
  await issue("tax", exempt);
  assert.equal(
    (await api("/preview", basket(item(p), item(other)))).code,
    "incompatible_lines",
  );
  assert.equal(
    (await api("/preview", basket(item(p, { quantity: 0 })))).http,
    400,
  );
  assert.equal(
    (await api("/preview", basket(...Array(21).fill(item(p))))).http,
    400,
  );
  const huge = await plan({ code: "huge", amount: 10000000 });
  assert.equal(
    (await api("/preview", basket(item(huge, { quantity: 2 })))).code,
    "invalid_amount",
  );
  const b = { country: "CI", lines: [item(p, { category: "books" })] };
  assert.equal((await write("enroll", { ...sale(p), basket: b })).http, 200);
  const i = (await api("/invoices")).data[0];
  assert.equal(i.tax, 0);
  const bad = credit(i, 1);
  bad.lines.push({ line: 1, amount: 1 });
  assert.equal((await issue("credit", bad)).code, "credit_limit");
  assert.equal((await issue("credit", credit(i, 99))).creditNote.total, 99);
});

async function paidCredit(
  ctx,
  { provider = "stripe", before = 0, subscribe = false, enabled = true } = {},
) {
  const f = await fiscalFixture(ctx, false, provider, subscribe);
  const {
    t,
    admin,
    write,
    plan,
    sale,
    payer,
    finish,
    api,
    invoice,
    issue,
    credit,
  } = f;
  canRefund.add(t);
  const settings = {
    action: "settings",
    enabled,
    version: 0,
    subscribe,
    destinationVersion: subscribe ? 1 : null,
    consent: true,
  };
  assert.deepEqual(await admin(settings, token, "refunds"), { ok: true });
  const key = await admin(
    issueLive(["read", "subscriptions", "billing", "fiscal", "refunds"]),
  );
  assert.ok(key.secret, key.code);
  const link = await write("enroll", sale(await plan({ cadence: "once" })));
  const draft = (await api("/invoices")).data[0];
  if (before)
    assert.equal((await issue("credit", credit(draft, before))).http, 200);
  const accept = { ...consent15, revision: (await payer(link.url)).revision };
  if (provider === "jeko") accept.phone = "2250700000000";
  assert.equal((await payer(link.url, accept)).status, "processing");
  const auth = "PSP0012345678901";
  if (provider === "adyen") f.f.state.last.pspReference = auth;
  if (provider === "jeko") {
    assert.equal(await webhook(last, t), 200);
    await f.wake(link.id);
    await runtime.subscriptions.poll();
  } else await finish(link);
  const i = (await invoice(draft.id)).invoice;
  assert.equal(i.status, provider === "adyen" ? "authorized" : "paid");
  const refunds = (f.f.state.refunds = { sent: [], keys: [] });
  ctx.after(() => {
    delete f.f.state.refunds;
  });
  const cmd = (action, input, k = randomUUID()) =>
    refundApi(key.secret, { action, input }, k, "billing");
  const request = (amount, extras = {}) =>
    credit(i, amount, {
      expectedCredited: before,
      kind: "after_payment",
      refund: true,
      ...extras,
    });
  const send = (amount, k, extras) => cmd("credit", request(amount, extras), k);
  const settle = (n, extras = {}, k) =>
    cmd(
      "refundCredit",
      {
        invoiceId: i.id,
        noteId: n.id,
        expectedAmount: n.total,
        currency: n.currency,
        ...extras,
      },
      k,
    );
  const detail = () => invoice(i.id);
  const manual = () =>
    refundApi(
      key.secret,
      {
        paymentId: i.paymentId,
        reference: "External-18",
        currency: i.currency,
        reason: "requested_by_customer",
        amount: 25,
      },
      randomUUID(),
    );
  return {
    ...f,
    i,
    link,
    key,
    cmd,
    request,
    send,
    settle,
    detail,
    manual,
    refunds,
    event: adyenEvent(f.f, auth, { id: i.paymentId }),
  };
}

test("credit refunds: paid partial, replay race, signed updates, payer privacy and exact remainder after pre-credit", async (ctx) => {
  const {
    issue,
    link,
    payer,
    i,
    send,
    request,
    detail,
    refunds,
    settle,
    t,
    key,
    manual,
  } = await paidCredit(ctx, { before: 50, subscribe: true });
  assert.equal((await issue("credit", request(50))).http, 403);
  assert.equal((await send(150)).code, "credit_limit");
  const id = randomUUID();
  const pair = await Promise.all([send(49, id), send(49, id)]);
  assert.ok(
    pair.every((r) => r.http === 200),
    pair.map((x) => x.code).join(","),
  );
  assert.deepEqual(pair.map((r) => r.replayed).sort(), ["false", "true"]);
  const note = pair[0].creditNote,
    refund = note.refunds[0];
  assert.equal(note.id, pair[1].creditNote.id);
  assert.deepEqual(refunds.keys, [refund.id]);
  assert.equal(refund.paymentId, i.paymentId);
  assert.equal(refund.creditNoteId, note.id);
  assert.equal(refund.reference, note.number + "." + note.id + ".1");
  assert.equal(refunds.sent[0].amount, 49);
  assert.equal((await send(48, id)).code, "idempotency_conflict");
  assert.equal((await settle(note)).code, "credit_refund_conflict");
  assert.equal((await manual()).code, "refund_review");
  const r = await refundApi(
    key.secret,
    undefined,
    undefined,
    "refunds/" + refund.id,
  );
  assert.equal(r.creditNoteId, note.id);
  assert.equal(r.status, "succeeded");
  const view = (await payer(link.url)).billing.invoices[0].creditNotes.at(-1);
  assert.equal(view.refundStatus, "succeeded");
  assert.ok(!view.refunds && !view.reason);
  for (let n = 0; n < 6; n++) await runtime.deliver();
  const events = shipments
    .filter((x) => x.event.tenant === t && x.event.type === "refund.updated")
    .map((x) => x.event.data);
  assert.deepEqual(events.map((x) => x.status).sort(), [
    "succeeded",
    "unknown",
  ]);
  assert.ok(
    events.every((x) => x.creditNoteId === note.id && !x.reason && !x.original),
  );
  const end = await send(100, randomUUID(), { expectedCredited: 99 });
  assert.equal(end.creditNote.refunds[0].status, "succeeded");
  assert.equal((await detail()).refundEligibility.remaining, 0);
  assert.equal((await detail()).refundEligibility.blocked, "complete");
  assert.equal((await detail()).invoice.balance, 0);
  assert.deepEqual(
    refunds.sent.map((x) => x.amount),
    [49, 100],
  );
});
test("credit refunds: accounting-only remains opt-in, bind an existing note once, reject stale and competing requests", async (ctx) => {
  const { request, issue, refunds, settle, detail } = await paidCredit(ctx);
  const note = (await issue("credit", request(55, { refund: undefined })))
    .creditNote;
  assert.equal(note.refunds, undefined);
  assert.equal(refunds.keys.length, 0);
  assert.equal(
    (await settle(note, { expectedAmount: 20 })).code,
    "stale_version",
  );
  assert.equal((await settle(note, { currency: "USD" })).code, "stale_version");
  assert.equal((await settle(note, { noteId: randomUUID() })).http, 404);
  const results = await Promise.all([settle(note), settle(note)]);
  assert.deepEqual(results.map((x) => x.http).sort(), [200, 409]);
  assert.equal(refunds.keys.length, 1);
  assert.equal((await detail()).creditNotes.length, 1);
});
test("credit refunds: lost response recovered after restart without dispatch or retry permission", async (ctx) => {
  const { t, send, refunds, settle, detail } = await paidCredit(ctx);
  refunds.timeout = true;
  const k = randomUUID();
  const n = (await send(80, k)).creditNote;
  const r = n.refunds[0];
  assert.equal(r.status, "unknown");
  assert.equal(
    (await settle(n, { retryOf: r.id })).code,
    "credit_refund_conflict",
  );
  assert.equal(
    (await send(30, randomUUID(), { expectedCredited: 80 })).code,
    "refund_pending",
  );
  assert.equal((await detail()).creditNotes.length, 1);
  await app.close();
  await start(activeKeys);
  assert.equal((await send(80, k)).replayed, "true");
  await pool.query("UPDATE live_refunds SET next_check=now() WHERE tenant=$1", [
    t,
  ]);
  await Promise.all([runtime.reconcile(), runtime.reconcile()]);
  assert.equal((await detail()).creditNotes[0].refunds[0].status, "succeeded");
  assert.equal(refunds.sent.length, 1);
});
test("credit refunds: only explicit retry of a definitive failure, preserve history and document", async (ctx) => {
  const { send, refunds, settle, detail } = await paidCredit(ctx);
  refunds.status = "failed";
  const n = (await send(199)).creditNote;
  const failed = n.refunds[0];
  assert.equal(failed.status, "failed");
  assert.equal((await settle(n)).code, "credit_refund_conflict");
  assert.equal((await settle(n, { retryOf: randomUUID() })).http, 409);
  refunds.status = "succeeded";
  const retry = { retryOf: failed.id },
    id = randomUUID();
  const res = await settle(n, retry, id);
  assert.equal(res.http, 200, res.code);
  assert.equal((await settle(n, retry, id)).replayed, "true");
  assert.equal((await settle(n, retry)).http, 409);
  assert.deepEqual(
    res.creditNote.refunds.map((r) => r.status),
    ["failed", "succeeded"],
  );
  assert.equal(new Set(refunds.keys).size, 2);
  assert.equal((await detail()).creditNotes.length, 1);
});
test("credit refunds: manual payment correction, external evidence, ineligible kind and provider gates block linked movement", async (ctx) => {
  const { send, manual, refunds, detail, settle } = await paidCredit(ctx, {
    before: 50,
  });
  assert.equal(
    (await settle((await detail()).creditNotes[0])).code,
    "credit_not_paid",
  );
  assert.equal(
    (await send(20, randomUUID(), { kind: "before_payment" })).code,
    "credit_not_paid",
  );
  refunds.external = 1;
  assert.equal((await send(25)).code, "refund_unverified");
  refunds.external = 0;
  assert.equal((await manual()).status, "succeeded");
  assert.equal((await send(25)).code, "refund_review");
  assert.equal((await detail()).refundEligibility.otherFlow, true);
  assert.equal((await detail()).creditNotes.length, 1);
  assert.equal(refunds.sent.length, 1);
});
test("credit refunds: permissions are rechecked after prepare and before reservation", async (ctx) => {
  const { admin, key, t, send, refunds, detail } = await paidCredit(ctx);
  const id = (await keyView(t)).keys[0].id;
  assert.ok(key.secret);
  refunds.probe = async () => {
    delete refunds.probe;
    assert.deepEqual(await admin({ action: "revoke", id, version: 1 }), {
      ok: true,
    });
  };
  assert.equal((await send(99)).http, 401);
  assert.equal((await detail()).creditNotes.length, 0);
  assert.equal(refunds.keys.length, 0);
});
test("credit refunds: no new note, refund or counter on outbox rollback", async (ctx) => {
  const { send, detail, refunds } = await paidCredit(ctx, { subscribe: true });
  await pool.query(
    "ALTER TABLE live_deliveries ADD CONSTRAINT reject_credit_event CHECK(refund_id IS NULL) NOT VALID",
  );
  try {
    assert.equal((await send(99)).code, "internal_error");
  } finally {
    await pool.query(
      "ALTER TABLE live_deliveries DROP CONSTRAINT reject_credit_event",
    );
  }
  assert.equal((await detail()).creditNotes.length, 0);
  assert.equal(refunds.keys.length, 0);
  assert.match((await send(99)).creditNote.number, /-000001$/);
});
test("credit refunds: Adyen requires capture then follows pending, accepted and reversed", async (ctx) => {
  const { send, refunds, notify, event, detail } = await paidCredit(ctx, {
    provider: "adyen",
  });
  assert.equal((await send(75)).code, "credit_not_paid");
  assert.equal(await notify(event("CAPTURE", "ABC0123456789123")), 200);
  const res = await send(75);
  assert.equal(res.http, 200, res.code);
  const r = res.creditNote.refunds[0];
  assert.equal(r.status, "pending");
  assert.equal(refunds.sent.length, 1);
  const signal = (code) =>
    notify(event(code, refunds.sent[0].pspReference, r.id, 75));
  assert.equal(await signal("REFUND"), 200);
  assert.equal((await detail()).creditNotes[0].refunds[0].status, "accepted");
  await signal("REFUNDED_REVERSED");
  await signal("REFUND");
  assert.equal((await detail()).creditNotes[0].refunds[0].status, "reversed");
  assert.equal(refunds.sent.length, 1);
});
test("credit refunds: disabled refunds preserve accounting-only capability", async (ctx) => {
  const { send, request, issue, detail, refunds } = await paidCredit(ctx, {
    enabled: false,
  });
  assert.equal((await send(40)).code, "refund_disabled");
  assert.equal((await detail()).creditNotes.length, 0);
  assert.equal(
    (await issue("credit", request(40, { refund: undefined }))).http,
    200,
  );
  assert.equal(refunds.sent.length, 0);
});
test("credit refunds: direct Jeko cannot be replaced by a transfer", async (ctx) => {
  const { send, detail, refunds } = await paidCredit(ctx, { provider: "jeko" });
  assert.equal((await send(20)).code, "refund_unsupported");
  assert.equal((await detail()).creditNotes.length, 0);
  assert.equal(refunds.sent.length, 0);
});

test("credit refunds: linked retries share the independent daily limit and preserve the original authorization on replay", async (ctx) => {
  const { send, settle, detail, manual, refunds } = await paidCredit(ctx);
  refunds.status = "failed";
  const key = randomUUID();
  let note = (await send(50, key)).creditNote;
  const retry = () => settle(note, { retryOf: note.refunds.at(-1).id });
  for (let attempt = 2; attempt <= 5; attempt++) {
    const next = await retry();
    assert.equal(next.http, 200, next.code);
    note = next.creditNote;
    assert.equal(note.refunds.length, attempt);
  }
  assert.equal((await retry()).code, "quota_exhausted");
  assert.equal((await manual()).code, "quota_exhausted");
  assert.equal((await send(50, key)).creditNote.id, note.id);
  assert.equal((await detail()).creditNotes[0].refunds.length, 5);
  assert.equal(refunds.sent.length, 5);
});

test("credit refunds: another authorized merchant cannot read, settle or replay a note from a different organization", async (ctx) => {
  const first = await paidCredit(ctx);
  const key = randomUUID();
  const note = (await first.send(50, key)).creditNote;
  await newIdentity();
  const second = await paidCredit(ctx);
  const theirs = (await second.send(50, key)).creditNote;
  assert.notEqual(theirs.id, note.id);
  assert.equal(
    (await second.settle(note, { invoiceId: first.i.id })).http,
    404,
  );
  assert.equal((await second.settle(note)).http, 404);
  for (const path of [
    "billing/invoices/" + first.i.id + "/credit-notes/" + note.id,
    "refunds/" + note.refunds[0].id,
  ]) {
    assert.equal(
      (await refundApi(second.key.secret, undefined, undefined, path)).http,
      404,
    );
  }
  assert.equal(first.refunds.sent.length, 1);
  assert.equal(second.refunds.sent.length, 1);
});

async function reconciliationFixture(ctx, options) {
  const f = await paidCredit(ctx, options);
  const { i, t } = f;
  const provider = options?.provider ?? "stripe";
  const ops = await enrollMachine(t);
  const reader = await ops(issueLive(["read", "reconciliation"]));
  assert.ok(reader.secret, reader.code);
  const list = (query = "", secret = reader.secret) =>
    refundApi(secret, undefined, undefined, "refund-reconciliations?" + query);
  const account = (await bankReport(t)).accounts.find(
    (a) => a.provider === provider,
  );
  const run = (cmd) => ops(cmd, token, "settlements");
  const load = async (file) => {
    const view = await statementApi(t, { action: "preview", file });
    assert.equal(view.kind, "preview", view.code);
    const result = await run({ action: "import", file, digest: view.digest });
    assert.equal(result.kind, "saved", result.code);
    return result.id;
  };
  const batch = (
    ref,
    prefix = "A",
    amount = 50,
    original = "",
    payment = i.paymentId,
  ) => {
    const collected = i.balance ?? i.total,
      paid = (collected / 100).toFixed(2),
      net = ((collected - amount) / 100).toFixed(2),
      debit = (-amount / 100).toFixed(2);
    return {
      source: "standard",
      provider,
      store: account.store,
      csv:
        standardHeader.trim() +
        ",refund_reference,original_reference\n" +
        `PO${prefix},2026-12-28,EUR,TR${prefix},${net},${prefix}1,payment,${i.paymentId},${paid},0,${paid},,\n` +
        `PO${prefix},2026-12-28,EUR,TR${prefix},${net},${prefix}2,refund,${payment},${debit},0,${debit},${ref},${original}`,
    };
  };
  const bank = (amount) =>
    load({
      source: "bank",
      csv: bankHeader + `BK1,2027-01-01,EUR,${amount},TRA`,
    });
  const retire = (id) =>
    run({
      action: "retire",
      kind: "import",
      id,
      reason: "Correction du relevé",
    });
  const tariff = await run(
    rateCommand({
      provider,
      store: account.store,
      currency: "EUR",
      effective: "2020-01-01",
      bps: 0,
      fixed: 0,
    }),
  );
  assert.equal(tariff.kind, "ok", tariff.code);
  return { ...f, ops, reader, list, load, batch, bank, retire, account };
}
test("return reconciliation: independent read grant, case lifecycle, exact net across periods, withdrawal and isolation", async (ctx) => {
  const { i, t, ops, send, refunds, list, load, batch, bank, retire, key } =
    await reconciliationFixture(ctx);
  const note = (await send(50)).creditNote,
    r = note.refunds[0];
  assert.equal((await list("", key.secret)).http, 403);
  assert.equal((await list("limit=21")).http, 400);
  const query = "creditNoteId=" + note.id;
  const current = async () => {
    const res = await list(query);
    assert.equal(res.http, 200, res.code);
    assert.equal(res.data.length, 1);
    return res.data[0];
  };
  const initial = await current();
  assert.equal(initial.status, "awaiting_statement");
  assert.equal(initial.paymentId, i.paymentId);
  assert.equal(initial.creditNote.invoiceId, i.id);
  await scanCases(t);
  assert.equal(
    (await caseView(t, "active", { kind: "refund" })).cases.length,
    0,
  );
  const policy = await ops(
    policyCommand({ watchRefunds: true, graceHours: 0 }),
    token,
    "settlements/cases",
  );
  assert.equal(policy.kind, "ok", policy.code);
  await scanCases(t);
  assert.equal(
    (await caseView(t, "active", { kind: "refund" })).cases[0].subject,
    r.id,
  );
  await load(batch(r.id));
  const pending = await current();
  assert.equal(pending.status, "awaiting_bank", JSON.stringify(pending.issues));
  await scanCases(t);
  assert.equal(
    (await caseView(t, "resolved", { kind: "refund" })).cases.length,
    1,
  );
  const bankId = await bank("1.49");
  const verified = await current();
  assert.equal(verified.status, "matched", JSON.stringify(verified.issues));
  assert.equal(verified.settlement.debit, 50);
  assert.equal(verified.settlement.bank.amount, 149);
  assert.equal(verified.settlement.bank.date, "2027-01-01");
  assert.equal("entry" in verified.settlement.bank, false);
  const admin = await bankReport(t, "refunds", {
    currency: "EUR",
    month: initial.createdAt.slice(0, 7),
    search: r.id,
  });
  assert.equal(admin.kind, "snapshot", admin.code);
  assert.equal(admin.refunds[0].settlement.bank.entry, "BK1");
  await retire(bankId);
  assert.equal((await current()).status, "awaiting_bank");
  await bank("1.48");
  assert.deepEqual((await current()).issues, ["bank_amount"]);
  const other = await merchant(),
    foreign = await enrollMachine(other);
  const external = await foreign(issueLive(["read", "reconciliation"]));
  assert.ok(external.secret, external.code);
  assert.deepEqual((await list(query, external.secret)).data, []);
  assert.equal(refunds.sent.length, 1);
});
test("return reconciliation: document only, failed attempts and cursor filters", async (ctx) => {
  const { i, send, list, refunds } = await reconciliationFixture(ctx, {
    before: 50,
  });
  refunds.status = "failed";
  const n = (await send(50)).creditNote;
  const page = await list("invoiceId=" + i.id + "&limit=1");
  assert.equal(page.http, 200, page.code);
  assert.equal(page.data[0].creditNote.id, n.id);
  assert.equal(page.data[0].status, "failed");
  assert.equal(page.nextCursor, n.refunds[0].id);
  const rest = await list("invoiceId=" + i.id + "&after=" + page.nextCursor);
  assert.equal(rest.data[0].status, "document_only");
  assert.equal(rest.data[0].refund, null);
  assert.equal(rest.nextCursor, null);
  assert.deepEqual((await list("paymentId=" + randomUUID())).data, []);
});

test("return reconciliation: ambiguous, wrong and missing evidence cannot certify a standalone refund", async (ctx) => {
  const { manual, list, load, batch, bank, retire } =
    await reconciliationFixture(ctx);
  const r = await manual();
  const row = async () => (await list("refundId=" + r.id)).data[0];
  const bad = await load(batch(r.id, "B", 51, "wrongCharge", randomUUID()));
  const mismatch = await row();
  assert.equal(mismatch.creditNote, null);
  assert.equal(mismatch.status, "review");
  assert.ok(mismatch.issues.includes("refund_amount"));
  assert.ok(mismatch.issues.includes("refund_payment"));
  await retire(bad);
  await load(batch(r.id, "A", 25, "", ""));
  await bank("1.74");
  assert.equal((await row()).status, "matched");
  const duplicate = batch(r.id, "C", 25);
  duplicate.csv = duplicate.csv.replace(
    /C1,payment,.*1.99,0,1.99/,
    "C1,adjustment,,1.99,0,1.99",
  );
  const extra = await load(duplicate);
  assert.deepEqual((await row()).issues, ["refund_duplicate"]);
  await retire(extra);
  assert.equal((await row()).status, "matched");
});
test("return reconciliation: Adyen references, late acceptance and reversal invalidate the evidence without another dispatch", async (ctx) => {
  const { send, refunds, list, load, batch, bank, notify, event } =
    await reconciliationFixture(ctx, { provider: "adyen" });
  assert.equal(await notify(event("CAPTURE", "ABC0123456789123")), 200);
  const r = (await send(75)).creditNote.refunds[0];
  const row = async () => (await list("refundId=" + r.id)).data[0];
  const ref = refunds.sent[0].pspReference;
  assert.equal((await row()).status, "awaiting_provider");
  await load(batch(ref, "A", 75, "PSP0012345678901"));
  await bank("1.24");
  assert.ok((await row()).issues.includes("refund_state"));
  const signal = (code) => notify(event(code, ref, r.id, 75));
  assert.equal(await signal("REFUND"), 200);
  const verified = await row();
  assert.equal(verified.status, "matched", JSON.stringify(verified.issues));
  assert.equal(await signal("REFUNDED_REVERSED"), 200);
  assert.ok((await row()).issues.includes("refund_state"));
  assert.equal(refunds.sent.length, 1);
});

test("return reconciliation: a legacy row without refund ID never matches by amount or order", async (ctx) => {
  const { t, send, list, load, batch, bank } = await reconciliationFixture(ctx);
  const r = (await send(50)).creditNote.refunds[0];
  const file = batch("");
  file.csv = file.csv
    .split("\n")
    .map((row) => row.split(",").slice(0, 11).join(","))
    .join("\n");
  await load(file);
  await bank("1.49");
  const [report] = (await bankReport(t, "payouts", { currency: "EUR" }))
    .payouts;
  assert.deepEqual(report.issues, ["refund_unknown"]);
  const [row] = (await list("refundId=" + r.id)).data;
  assert.equal(row.status, "awaiting_statement");
  assert.equal(row.settlement, null);
});

test("return reconciliation: pagination survives a first refund between pages", async (ctx) => {
  const { i, send, list, settle } = await reconciliationFixture(ctx, {
    before: 50,
  });
  const note = (await send(25, randomUUID(), { refund: undefined })).creditNote;
  const page = await list("limit=1");
  assert.equal(page.nextCursor, note.id);
  const response = await settle(note);
  assert.equal(response.http, 200, response.code);
  const older = await list("invoiceId=" + i.id + "&after=" + page.nextCursor);
  assert.equal(older.data.length, 1);
  assert.equal(older.data[0].creditNote.kind, "before_payment");
  const refreshed = await list("creditNoteId=" + note.id);
  assert.equal(refreshed.data.length, 1);
  assert.equal(refreshed.data[0].refund.id, response.creditNote.refunds[0].id);
});
test("return reconciliation: scheduled Stripe and Qonto evidence match a net payout, then invalidate on a changed PSP refund ID", async (ctx) => {
  const { i, t, ops, send, refunds, list, account } =
    await reconciliationFixture(ctx, { before: 50 });
  const n = (await send(50)).creditNote;
  const read = async () => (await list("refundId=" + n.refunds[0].id)).data[0];
  const bank = qsetup();
  const processor = {
    driver: "stripe",
    label: "Stripe EUR",
    store: account.store,
    minutes: 360,
    since: dated,
    secret: "rk_live_" + key(),
  };
  const source = (cmd) => ops(cmd, token, "settlements/sources");
  for (const config of [bank, processor]) {
    const created = await source(enroll(config));
    assert.equal(created.kind, "ok", created.code);
  }
  ctx.after(async () => {
    await pool.query(
      "UPDATE statement_sources SET due_at=NULL,state='paused',lease=NULL,lease_until=NULL WHERE tenant=$1",
      [t],
    );
  });
  const charge = {
    id: "ch_1234",
    metadata: { payrako_id: i.paymentId, payrako_account: account.store },
  };
  const credit = qentry(bank.account, { amount_cents: 99 });
  let ref = refunds.sent[0].id;
  const page = (data) => replied({ object: "list", data, has_more: false });
  const movement = (id, amount, category, source) => ({
    id,
    amount,
    fee: 0,
    net: amount,
    currency: "eur",
    reporting_category: category,
    source,
  });
  const arrival = Date.parse(dated) / 1000;
  fetchStatement = async (url) => {
    if (url.hostname === "thirdparty.qonto.com") return qpage([credit]);
    assert.equal(url.hostname, "api.stripe.com");
    switch (url.pathname) {
      case "/v1/account":
        return replied({ id: account.store, object: "account" });
      case "/v1/charges/ch_1234":
        return replied(charge);
      case "/v1/payouts":
        return page([
          {
            id: "po_net",
            livemode: true,
            automatic: true,
            currency: "eur",
            amount: 99,
            arrival_date: arrival,
            status: "paid",
            reconciliation_status: "completed",
            trace_id: { value: "TRACK-12" },
          },
        ]);
      case "/v1/balance_transactions":
        return page([
          movement("txn_pay", 149, "charge", charge),
          movement("txn_ref", -50, "refund", { id: ref, charge: charge.id }),
        ]);
      default:
        assert.fail(url.pathname);
    }
  };
  await runtime.collectStatements();
  const history = await streams(t);
  assert.ok(
    history.runs.length === 2 &&
      history.runs.every((r) => r.outcome === "imported"),
    JSON.stringify(history.runs.map((r) => r.code)),
  );
  const matched = await read();
  assert.equal(matched.status, "matched", JSON.stringify(matched.issues));
  assert.equal(matched.settlement.bank.amount, 99);
  // Re-read the same reporting window after a source amendment.
  ref = "re_changed";
  await pool.query(
    "UPDATE statement_sources SET position=origin,due_at=now() WHERE tenant=$1 AND driver='stripe'",
    [t],
  );
  await runtime.sync.poll();
  assert.equal((await streams(t)).runs[0].code, "sync_conflict");
  assert.deepEqual((await read()).issues, ["source_changed"]);
  assert.equal(refunds.sent.length, 1);
});
