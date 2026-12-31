import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHmac } from "node:crypto";
import { createJeko, methods } from "../dist/psp/jeko/protocol.js";
import { loopback } from "../dist/psp/jeko/local.js";
import { ConnectorRegistry } from "../dist/modules/connectors/public-api.js";
import {
  gateway,
  lookupFor,
  verifierFor,
} from "../dist/modules/connectors/infrastructure/gateway.js";

const account = {
  storeId: randomUUID(),
  apiKey: randomUUID(),
  apiKeyId: randomUUID(),
  webhookSecret: randomUUID(),
  successUrl: "https://merchant.invalid/paid",
  errorUrl: "https://merchant.invalid/error",
  operatorOrigins: {
    orange: "https://webpay.orange.ci",
    wave: "https://wave.example",
    djamo: "https://djamo.example",
  },
};
const options = { account: () => account };
const id = randomUUID();
const input = {
  provider: "jeko",
  tenant: "demo",
  operation: randomUUID(),
  id: randomUUID(),
  currency: "XOF",
  amount: 4900,
};
const dispatch = (paymentMethod) => ({
  ...input,
  request: {
    kind: "payment",
    capture: "auto",
    currency: "XOF",
    amount: 4900,
    boundTo: "jeko",
    direct: { paymentMethod, payerPhone: "2250700000000" },
  },
});
const reference = (method) =>
  "pr_" + input.operation + "_" + input.id + "_" + method;
const pending = (method) => ({
  id,
  storeId: account.storeId,
  reference: reference(method),
  paymentMethod: method,
  type: "redirect",
  status: "pending",
  errorReason: null,
  redirectUrl: account.operatorOrigins[method]
    ? account.operatorOrigins[method] + "/checkout?ref=abc"
    : "https://pay.jeko.africa/pay_request/pr/" + id,
});
const registry = (exchange) =>
  new ConnectorRegistry([createJeko({ ...options, exchange })]);

for (const method of methods) {
  test(
    "Jèko direct " +
      method +
      " sends XOF cents and never exposes hosted checkout",
    async () => {
      let sent;
      const catalog = registry(async (url, init) => {
        sent = { url, init };
        return Response.json(pending(method), {
          status: 201,
          headers: { "retry-after": "70" },
        });
      });
      const response = await gateway(catalog).send(dispatch(method));
      assert.equal(
        sent.url.href,
        "https://api.jeko.africa/partner_api/payment_requests",
      );
      assert.equal(sent.init.method, "POST");
      assert.equal(sent.init.redirect, "error");
      assert.ok(sent.init.signal instanceof AbortSignal);
      assert.equal(sent.init.headers["X-API-KEY-ID"], account.apiKeyId);
      assert.equal(sent.init.headers["X-API-KEY"], account.apiKey);
      assert.deepEqual(JSON.parse(sent.init.body), {
        storeId: account.storeId,
        amountCents: 490000,
        currency: "XOF",
        reference: reference(method),
        paymentDetails: {
          type: "redirect",
          data: {
            paymentMethod: method,
            payerPhone: "+2250700000000",
            forceProviderDirect: true,
            successUrl: account.successUrl,
            errorUrl: account.errorUrl,
          },
        },
      });
      assert.deepEqual(response, {
        status: "pending",
        reference: id,
        retryAfterSeconds: 70,
        nextAction: ["moov", "mtn"].includes(method)
          ? { type: "ussd", paymentMethod: method }
          : {
              type: "redirect",
              paymentMethod: method,
              url: pending(method).redirectUrl,
            },
      });
    },
  );
}
test("no HTTP on malformed input or on unbound, manual, incompatible payments", async () => {
  let calls = 0;
  const adapter = gateway(
    registry(async () => {
      calls++;
      throw Error();
    }),
  );
  const req = dispatch("wave");
  for (const patch of [
    { boundTo: undefined },
    { capture: "manual" },
    { currency: "EUR" },
    { direct: undefined },
    { direct: { paymentMethod: "wave", payerPhone: "0700000000" } },
    { direct: { paymentMethod: "jeko", payerPhone: "+2250700000000" } },
  ]) {
    const result = await adapter.send({
      ...req,
      request: { ...req.request, ...patch },
    });
    assert.equal(result.status, "unknown");
  }
  assert.equal(calls, 0);
  for (const origin of [
    "https://api.jeko.africa",
    "http://other:4619",
    "http://127.0.0.1:8080/admin",
    "http://user@127.0.0.1:4619",
  ]) {
    assert.throws(() => loopback(origin));
  }
});
test("400 after operator dispatch, consumed reference, throttling and bad replies cannot authorize retries", async () => {
  for (const response of [
    Response.json(
      { id: "third_party_payment_provider_error" },
      { status: 400 },
    ),
    Response.json(
      { id: "payment_request_exists_with_reference" },
      { status: 409 },
    ),
    new Response(null, { status: 429 }),
    new Response(null, { status: 503 }),
    new Response("invalid"),
    Response.json({ ...pending("wave"), reference: "another" }),
    Response.json({ ...pending("wave"), storeId: randomUUID() }),
    Response.json({ ...pending("wave"), paymentMethod: "orange" }),
  ]) {
    let sent = 0;
    const catalog = registry(async () => {
      sent++;
      return response;
    });
    assert.deepEqual(await gateway(catalog).send(dispatch("wave")), {
      status: "unknown",
    });
    assert.equal(sent, 1);
  }
});
test("untrusted redirect targets never reach a payer", async () => {
  for (const redirectUrl of [
    "javascript:alert(1)",
    "https://pay.jeko.africa/pay_request/pr/" + id,
    "https://wave.example.other.example/",
    "https://user@wave.example/",
    "http://wave.example/",
  ]) {
    const catalog = registry(async () =>
      Response.json({ ...pending("wave"), redirectUrl }),
    );
    const result = await gateway(catalog).send(dispatch("wave"));
    assert.equal(result.nextAction, undefined);
    assert.equal(result.reference, id);
  }
});
test("lookup requires a scoped transaction and never confirms an expired or mismatched response", async () => {
  const tx = {
    id: "txn_test",
    amount: { amount: 490000, currency: "XOF" },
    status: "success",
  };
  const row = { ...pending("wave"), status: "success", transaction: tx };
  let seen;
  const read = async (patch) =>
    lookupFor(
      registry(async (url, init) => {
        seen = { url, init };
        return Response.json({ ...row, ...patch });
      }),
    )(input, id);
  assert.deepEqual(await read({}), {
    ...input,
    status: "confirmed",
    reference: id,
  });
  assert.equal(seen.init.method, "GET");
  assert.equal(seen.url.pathname, "/partner_api/payment_requests/" + id);
  for (const patch of [
    { id: randomUUID() },
    { storeId: randomUUID() },
    { reference: "another" },
    { transaction: null },
    { transaction: { ...tx, amount: { amount: 4900, currency: "XOF" } } },
    { transaction: { ...tx, amount: { amount: 490000, currency: "EUR" } } },
    {
      status: "error",
      errorReason: "EXPIRED",
      transaction: { ...tx, status: "error" },
    },
  ]) {
    assert.equal(await read(patch), undefined);
  }
  assert.deepEqual(
    await read({
      status: "error",
      errorReason: "DECLINED",
      transaction: { ...tx, status: "error" },
    }),
    { ...input, status: "declined" },
  );
});
test("only signed successful collection events for the right store become receipts", async () => {
  const catalog = registry(async () => {
    throw Error();
  });
  const event = {
    id: "txn_test",
    storeId: account.storeId,
    transactionType: "payment",
    amount: { amount: 490000, currency: "XOF" },
    paymentMethod: "wave",
    status: "success",
    transactionDetails: { id, reference: reference("wave") },
  };
  function hook(patch = {}, headers = {}, suffix = "") {
    const raw = JSON.stringify({ ...event, ...patch }, null, 1);
    const signature = createHmac("sha256", account.webhookSecret)
      .update(raw)
      .digest("hex");
    return verifierFor(catalog)({
      tenant: "demo",
      provider: "jeko",
      raw: Buffer.from(raw + suffix),
      headers: {
        "jeko-event": "TRANSACTION_COMPLETED",
        "jeko-signature": signature,
        ...headers,
      },
    });
  }
  assert.deepEqual(await hook(), {
    operation: input.operation,
    attempt: input.id,
    provider: "jeko",
    tenant: "demo",
    amount: 4900,
    currency: "XOF",
    outcome: "succeeded",
    paymentMethod: "wave",
    eventId: id,
    reference: id,
  });
  await assert.rejects(hook({}, {}, " "), /invalid_signature/);
  for (const patch of [
    { status: "error" },
    { transactionType: "transfer" },
    { storeId: randomUUID() },
    { paymentMethod: "orange" },
    { amount: { amount: 490001, currency: "XOF" } },
    { transactionDetails: { id } },
  ])
    await assert.rejects(hook(patch), /invalid_signature/);
  await assert.rejects(
    hook({}, { "jeko-event": "ESCROW_HELD" }),
    /invalid_signature/,
  );
  await assert.rejects(
    hook({}, { "jeko-signature": "bad" }),
    /invalid_signature/,
  );
});
