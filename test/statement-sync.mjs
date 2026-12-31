import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  endpoint,
  outbound,
  reader,
} from "../dist/modules/statement-sync/infrastructure/http.js";
import {
  readers,
  configure,
} from "../dist/modules/statement-sync/infrastructure/readers.js";
import {
  day,
  failure,
  Transient,
  windowFor,
} from "../dist/modules/statement-sync/domain/source.js";
const base = "https://reports.example.org/files";
test("statement URLs require one public HTTPS origin without credentials, path tricks or redirects", async () => {
  for (const raw of [
    "http://reports.example.org/files",
    "https://127.0.0.1/s",
    "https://[::1]/s",
    "https://somebody@example.org/s",
    "https://reports.example.org:8080/s",
    base + "?token=abc",
    base + "#test",
    base + "/../private",
    base + "%2Fprivate",
  ]) {
    assert.throws(() => endpoint(raw), { code: "sync_blocked" });
  }
  const url = endpoint(base);
  const get = reader(async () => ({ status: 302, body: "" }), url.hostname);
  await assert.rejects(get(url, {}), { code: "sync_blocked" });
  await assert.rejects(get(new URL("https://elsewhere.example.org/"), {}), {
    code: "sync_blocked",
  });
  for (const answers of [
    [],
    ["93.184.216.34", "192.168.1.2"],
    ["::ffff:127.0.0.1"],
    ["fd00::1"],
    ["169.254.169.254"],
  ]) {
    await assert.rejects(
      outbound(async () => answers)(url, {}, AbortSignal.timeout(1000)),
      { code: "sync_blocked" },
    );
  }
});
test("statement backoff obeys Retry-After within bounds and exhausts after six attempts", async () => {
  const request = reader(
    async () => ({
      status: 429,
      retryAfter: 86405,
      body: "private upstream detail",
    }),
    endpoint(base).hostname,
  );
  await assert.rejects(request(endpoint(base), {}), (e) => {
    assert.deepEqual(failure(e, 1), { code: "sync_rate", delay: 86400 });
    assert.deepEqual(failure(e, 6), { code: "sync_rate", delay: 0 });
    return true;
  });
  assert.equal(failure(new Transient("sync_network"), 4).delay, 480);
  assert.deepEqual(failure(Error("secret text"), 1), {
    code: "sync_internal",
    delay: 0,
  });
});
test("window checkpoints bound catch-up, overlap and delay recent events", () => {
  const origin = 12 * day;
  assert.deepEqual(
    windowFor({ driver: "stripe", origin, position: origin }, 30 * day),
    { start: origin, until: 19 * day, more: true },
  );
  assert.deepEqual(
    windowFor({ driver: "qonto", origin, position: 13 * day }, 14 * day),
    { start: 13 * day - 300, until: 14 * day - 120, more: false },
  );
  assert.throws(() => configure({ driver: "stripe", since: "2099-01-01" }), {
    code: "sync_sequence",
  });
});
const response = (data) => ({ status: 200, body: JSON.stringify(data) });
test("numbered statements reject skipped, oversized and malformed responses", async () => {
  const job = {
    source: { driver: "bank_feed", host: endpoint(base).hostname, position: 2 },
  };
  for (const [body, code] of [
    [{ sequence: 3, csv: "bad" }, "sync_sequence"],
    [{ sequence: 2, csv: "x".repeat(262145) }, "sync_large"],
    [{ sequence: 2, csv: "x", url: base }, "sync_format"],
  ]) {
    await assert.rejects(
      readers(async () => response(body))(job, {
        endpoint: base,
        secret: randomUUID(),
      }),
      { code },
    );
  }
});
test("Qonto refuses repeated transactions across pages and unsupported currencies", async () => {
  const account = randomUUID(),
    keys = { login: "account", account, secret: randomUUID() };
  const job = {
    source: {
      driver: "qonto",
      host: "thirdparty.qonto.com",
      position: day,
      origin: day,
    },
    now: 3 * day,
  };
  const tx = {
    id: randomUUID(),
    bank_account_id: account,
    amount_cents: 12,
    status: "completed",
    side: "credit",
    settled_at: new Date(day * 1000).toISOString(),
    currency: "EUR",
  };
  const read = readers(async (url) => {
    const page = Number(url.searchParams.get("page"));
    return response({
      transactions: [tx],
      meta: {
        current_page: page,
        next_page: page === 1 ? 2 : null,
        total_count: 2,
      },
    });
  });
  await assert.rejects(read(job, keys), { code: "sync_remote" });
  tx.currency = "JPY";
  await assert.rejects(read(job, keys), { code: "sync_format" });
});
test("Stripe waits for settlement details and verifies account ownership before requesting payouts", async () => {
  const job = {
    source: {
      driver: "stripe",
      host: "api.stripe.com",
      store: "acct_1",
      position: day,
      origin: day,
    },
    now: 3 * day,
  };
  const keys = { secret: randomUUID() };
  let listed = 0;
  const read = readers(async (url) => {
    if (url.pathname === "/v1/account")
      return response({ id: "acct_1", object: "account" });
    assert.equal(url.pathname, "/v1/payouts");
    listed++;
    return response({
      object: "list",
      data: [
        {
          id: "po_1",
          amount: 100,
          automatic: true,
          status: "paid",
          reconciliation_status: "in_progress",
          arrival_date: day + 1,
          currency: "usd",
          livemode: true,
        },
      ],
      has_more: false,
    });
  });
  const page = await read(job, keys);
  assert.equal(page.waiting, true);
  assert.equal(page.next, day);
  assert.equal(page.statement, undefined);
  job.source.store = "acct_2";
  await assert.rejects(read(job, keys), { code: "sync_account" });
  assert.equal(listed, 1);
});

test("return reconciliation: Stripe synchronizes expanded and unexpanded refund sources under the configured account", async () => {
  const job = {
    source: {
      driver: "stripe",
      host: "api.stripe.com",
      store: "acct_1",
      position: day,
      origin: day,
    },
    now: 3 * day,
  };
  const refund = {
    id: "re_1",
    charge: "ch_1",
    metadata: { payrako_id: "payment" },
  };
  for (const source of [refund, refund.id]) {
    const read = readers(async (url) => {
      switch (url.pathname) {
        case "/v1/account":
          return response({ id: "acct_1", object: "account" });
        case "/v1/payouts":
          return response({
            object: "list",
            has_more: false,
            data: [
              {
                id: "po_1",
                amount: 75,
                automatic: true,
                status: "paid",
                reconciliation_status: "completed",
                arrival_date: day + 1,
                currency: "usd",
                livemode: true,
              },
            ],
          });
        case "/v1/balance_transactions":
          return response({
            object: "list",
            has_more: false,
            data: [
              {
                id: "txn_1",
                currency: "usd",
                reporting_category: "refund",
                amount: -25,
                fee: 0,
                net: -25,
                source,
              },
            ],
          });
        case "/v1/refunds/re_1":
          return response(refund);
        case "/v1/charges/ch_1":
          return response({
            id: "ch_1",
            metadata: { payrako_id: "payment", payrako_account: "acct_1" },
          });
        default:
          assert.fail(url.pathname);
      }
    });
    const page = await read(job, { secret: randomUUID() });
    const item = page.statement.batches[0].items[0];
    assert.equal(item.refundRef, "re_1");
    assert.equal(item.originalRef, "ch_1");
    assert.equal(item.paymentRef, "payment");
  }
});
