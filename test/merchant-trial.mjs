import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { merchantJeko } from "../dist/psp/jeko/merchant.js";
import { Trial } from "../dist/merchant-trial/trial.js";
import { LocalJournal } from "../dist/merchant-trial/journal.js";
import { trialServer } from "../dist/bootstrap/merchant-trial.js";

const account = { apiKey: randomUUID(), apiKeyId: randomUUID() };
const store = { id: randomUUID(), name: "Fake shop" };
const phone = "+2250500000000";
const urls = {
  successUrl: "https://merchant.example/ok",
  errorUrl: "https://merchant.example/failed",
};
const session = randomUUID();
const setup = { action: "discover", ...account };
const prepare = { action: "prepare", amount: 110, method: "mtn", phone };
const confirm = (ticket) => ({ action: "confirm", ticket, consent: true });
function fixture(t) {
  let now = Date.now();
  const id = randomUUID(),
    key = randomBytes(32);
  const dir = mkdtempSync(join(tmpdir(), "trial-"));
  const file = join(dir, "vault.sqlite");
  const state = {
    calls: [],
    key,
    file,
    advance: (n) => {
      now += n;
    },
  };
  const gateway = merchantJeko(async (url, init) => {
    state.calls.push({ url, init });
    if (url.pathname.endsWith("/stores"))
      return (
        state.storesReply?.() ??
        Response.json([{ ...store, secret: account.apiKey }])
      );
    if (init.method === "POST") {
      const { storeId, reference, paymentDetails } = JSON.parse(init.body);
      state.row = {
        id,
        storeId,
        reference,
        paymentMethod: paymentDetails.data.paymentMethod,
        type: "redirect",
        status: "pending",
        redirectUrl: "https://pay.jeko.africa/unsafe",
      };
      if (state.post) return state.post();
      return Response.json(state.row, {
        status: 201,
        headers: { "Retry-After": "30" },
      });
    }
    return Response.json({
      ...state.row,
      status: "success",
      transaction: {
        id: "txn_7",
        amount: { amount: 11000, currency: "XOF" },
        status: "success",
      },
      ...state.patch,
    });
  });
  function start() {
    state.journal?.close();
    state.journal = new LocalJournal(file, key);
    state.trial = new Trial(state.journal, gateway, () => now);
  }
  start();
  t.after(() => {
    state.journal.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const run = (data, s = session) => state.trial.handle(s, data);
  return Object.assign(state, {
    run,
    restart: start,
    configure: async () => {
      const ticket = (await run(setup)).ticket;
      return run({ action: "save", ticket, storeId: store.id, ...urls });
    },
    review: async () => {
      const { revision } = await run({ action: "state" });
      return run({ ...prepare, revision });
    },
  });
}
test("key discovery is read-only, validates store membership, rejects unsafe return URLs and never returns credentials", async (t) => {
  const f = fixture(t);
  const r = await f.run(setup);
  assert.deepEqual(r.stores, [store]);
  assert.equal(
    f.calls[0].url.href,
    "https://api.jeko.africa/partner_api/stores",
  );
  assert.equal(f.calls[0].init.headers["X-API-KEY"], account.apiKey);
  const save = { action: "save", ticket: r.ticket, ...urls, storeId: store.id };
  for (const patch of [
    { storeId: randomUUID() },
    { successUrl: "http://127.0.0.1" },
    { errorUrl: "https://user@merchant.example" },
    { baseUrl: "https://another.example" },
  ]) {
    assert.ok((await f.run({ ...save, ...patch })).error);
  }
  assert.equal((await f.run(save, randomUUID())).error, "expired");
  f.advance(300001);
  assert.equal((await f.run(save)).error, "expired");
  for (const status of [401, 403, 429]) {
    f.storesReply = () => Response.json(account, { status });
    assert.ok((await f.run(setup)).error);
  }
  assert.ok(f.calls.every((c) => c.init.method === "GET"));
  assert.equal((await f.run({ action: "state" })).store, undefined);
});
test("keys are encrypted, isolated from the demo, replaceable and removable across restarts", async (t) => {
  const f = fixture(t);
  const snapshot = await f.configure();
  assert.deepEqual(snapshot.store, store);
  for (const secret of Object.values(account)) {
    assert.ok(!JSON.stringify(snapshot).includes(secret));
    assert.ok(!readFileSync(f.file).includes(secret));
  }
  assert.throws(() => new LocalJournal(f.file, randomBytes(32)));
  f.restart();
  assert.deepEqual((await f.run({ action: "state" })).store, store);
  const draft = await f.review();
  const updated = await f.configure();
  assert.equal((await f.run(confirm(draft.ticket))).error, "expired");
  await f.run({ action: "remove", revision: updated.revision });
  f.restart();
  assert.equal((await f.run({ action: "state" })).store, undefined);
  assert.equal(f.journal.load().state.account, undefined);
});
test("no payment without a fresh same-session review, an explicit confirmation and a valid amount", async (t) => {
  const f = fixture(t);
  const { revision } = await f.configure();
  for (const patch of [
    { amount: 0 },
    { amount: 1001 },
    { amount: 1.5 },
    { method: "jeko" },
    { phone: "01234" },
    { forceProviderDirect: false },
  ]) {
    assert.ok((await f.run({ ...prepare, revision, ...patch })).error);
  }
  const draft = await f.review();
  assert.equal(draft.phone, phone);
  const send = confirm(draft.ticket);
  assert.equal((await f.run(send, "other")).error, "expired");
  assert.ok((await f.run({ ...send, consent: false })).error);
  assert.ok((await f.run({ ...send, amount: 100 })).error);
  f.advance(300001);
  assert.equal((await f.run(send)).error, "expired");
  assert.equal(f.calls.length, 1);
});
test("double confirmation makes one direct POST, USSD has no link and a restart recovers by scoped GET", async (t) => {
  const f = fixture(t);
  await f.configure();
  const cmd = confirm((await f.review()).ticket);
  const [view, duplicate] = await Promise.all([f.run(cmd), f.run(cmd)]);
  assert.equal(duplicate.error, "busy");
  assert.equal(view.last.status, "pending");
  assert.equal(view.last.nextAction.type, "ussd");
  assert.equal(view.last.nextAction.url, undefined);
  assert.ok(!JSON.stringify(f.journal.load().state).includes(phone));
  const post = f.calls[1];
  assert.equal(
    post.url.href,
    "https://api.jeko.africa/partner_api/payment_requests",
  );
  assert.equal(post.init.redirect, "error");
  const payload = JSON.parse(post.init.body);
  assert.equal(payload.amountCents, 11000);
  assert.deepEqual(payload.paymentDetails, {
    type: "redirect",
    data: {
      paymentMethod: "mtn",
      payerPhone: phone,
      forceProviderDirect: true,
      ...urls,
    },
  });
  f.restart();
  assert.ok((await f.run(cmd)).error);
  const check = { action: "check", id: view.last.id };
  await f.run(check);
  assert.equal(f.calls.length, 2);
  f.advance(30001);
  assert.equal((await f.run(check)).last.status, "confirmed");
  assert.equal(
    f.calls.at(-1).url.pathname,
    "/partner_api/payment_requests/" + f.row.id,
  );
  await f.run(check);
  assert.deepEqual(
    f.calls.map((c) => c.init.method),
    ["GET", "POST", "GET"],
  );
});
test("transport failure remains durable and blocks recharging until matching provider proof arrives", async (t) => {
  const f = fixture(t);
  await f.configure();
  f.post = () => {
    throw Error("lost response");
  };
  const view = await f.run(confirm((await f.review()).ticket));
  assert.equal(view.last.status, "unknown");
  f.restart();
  assert.equal((await f.review()).error, "pending");
  const check = { action: "check", id: view.last.id, requestId: f.row.id };
  f.patch = { storeId: randomUUID() };
  assert.equal((await f.run(check)).last.status, "unknown");
  f.patch = {
    paymentMethod: "wave",
    reference: f.row.reference.replace(/_mtn$/, "_wave"),
  };
  f.advance(61000);
  assert.equal((await f.run(check)).last.status, "unknown");
  f.patch = {};
  f.advance(61000);
  assert.equal((await f.run(check)).last.status, "confirmed");
  assert.equal(f.calls.filter((c) => c.init.method === "POST").length, 1);
});
test("only allowlisted operator pages are exposed and no hosted fallback is opened", async (t) => {
  const f = fixture(t);
  const { revision } = await f.configure();
  const draft = await f.run({ ...prepare, method: "wave", revision });
  f.post = () =>
    Response.json({ ...f.row, redirectUrl: "https://pay.wave.com/c/example" });
  const view = await f.run(confirm(draft.ticket));
  assert.equal(view.last.nextAction.url, "https://pay.wave.com/c/example");
  f.advance(1800001);
  assert.equal((await f.run({ action: "state" })).last.nextAction, undefined);
});
test("merchant server rejects unauthenticated and malformed access", async (t) => {
  const f = fixture(t),
    token = randomBytes(32).toString("hex");
  const server = trialServer(f.trial, token);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const url = "http://127.0.0.1:" + server.address().port + "/v1/trial";
  const post = (headers) =>
    fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ action: "state" }),
    });
  assert.equal((await post({})).status, 403);
  const authorization = "Bearer " + token;
  assert.equal((await post({ authorization })).status, 403);
  const ok = await post({
    authorization,
    "x-dashboard-session": randomBytes(32).toString("hex"),
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("cache-control"), "no-store");
  assert.equal(f.calls.length, 0);
});
