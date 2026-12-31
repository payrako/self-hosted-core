import { randomBytes, randomUUID, createHmac } from "node:crypto";
import assert from "node:assert/strict";
import { liveStripe } from "../../dist/modules/connectors/infrastructure/live-stripe.js";
import { liveAdyen } from "../../dist/modules/connectors/infrastructure/live-adyen.js";

const random = () => randomBytes(32).toString("hex");
export function fixture(provider) {
  const stripe = provider === "stripe";
  const merchantAccount = "AtelierCI",
    livePrefix = "0123456789abcdef-Atelier";
  const storeId = stripe ? "acct_" + random() : merchantAccount;
  const apiKey = stripe ? "rk_live_" + random() : random(),
    webhookSecret = stripe ? "whsec_" + random() : random();
  const keys = stripe ? { apiKey } : { apiKey, livePrefix, merchantAccount };
  const calls = [],
    sessions = new Map();
  const state = {};
  const adapter = (stripe ? liveStripe : liveAdyen)(async (url, init) => {
    calls.push(url.pathname);
    assert.equal(init.redirect, "error");
    assert.equal(init.cache, "no-store");
    if (
      state.disputes &&
      (url.pathname.includes("/disputes/") ||
        url.pathname.includes("DisputeService") ||
        url.pathname === "/v1/files" ||
        url.searchParams.has("payment_intent"))
    )
      return state.disputes(url, init);
    assert.equal(
      url.origin,
      stripe
        ? "https://api.stripe.com"
        : "https://" +
            livePrefix.toLowerCase() +
            "-checkout-live.adyenpayments.com",
    );
    assert.equal(
      init.headers[stripe ? "Authorization" : "X-API-Key"],
      stripe ? "Bearer " + apiKey : apiKey,
    );
    if (
      url.pathname.endsWith("/account") ||
      url.pathname.endsWith("/paymentMethods")
    ) {
      if (state.onProbe) await state.onProbe();
      if (state.probeDown)
        return Response.json({ message: apiKey }, { status: state.probeDown });
    }
    if (state.denied)
      return Response.json({ message: apiKey }, { status: 403 });
    if (url.pathname === "/v1/account") {
      assert.equal(init.method, "GET");
      return Response.json({
        id: storeId,
        object: "account",
        charges_enabled: true,
        email: "hidden@example.org",
      });
    }
    if (url.pathname === "/checkout/v72/paymentMethods") {
      assert.deepEqual(JSON.parse(init.body), { merchantAccount });
      return Response.json({ paymentMethods: [{ type: "scheme" }] });
    }
    if (
      state.billing &&
      !url.pathname.endsWith("/refunds") &&
      /\/(payment_intents|payments|storedPaymentMethods)(\/|$)/.test(
        url.pathname,
      )
    )
      return state.billing(url, init);
    const fixture = state.refunds;
    if (fixture && url.pathname.includes("/refunds")) {
      if (init.method === "GET") {
        if (fixture.readDown) throw Error("read unavailable");
        if (url.pathname.endsWith("/refunds"))
          return Response.json({ object: "list", data: fixture.sent });
        return Response.json(
          fixture.sent.find((x) => url.pathname.endsWith(x.id)) ?? {},
        );
      }
      const id = init.headers["Idempotency-Key"];
      const input = stripe
        ? Object.fromEntries(new URLSearchParams(init.body))
        : JSON.parse(init.body);
      const row = stripe
        ? {
            object: "refund",
            id: "re_" + random(),
            amount: Number(input.amount),
            currency: "eur",
            charge: input.charge,
            metadata: {
              payrako_refund: input["metadata[payrako_refund]"],
              payrako_id: input["metadata[payrako_id]"],
            },
            status: fixture.status ?? "succeeded",
          }
        : {
            ...input,
            pspReference: "AB" + random().slice(0, 14),
            paymentPspReference: url.pathname.split("/").at(-2),
            status: "received",
          };
      fixture.keys.push(id);
      fixture.sent.push(row);
      if (fixture.before) await fixture.before(row);
      if (fixture.timeout) throw Error("lost");
      if (fixture.http) return Response.json({}, { status: fixture.http });
      if (fixture.mismatch) return Response.json({ ...row, amount: 1 });
      return Response.json(row);
    }
    if (
      fixture &&
      stripe &&
      url.searchParams.get("expand[]") === "payment_intent.latest_charge"
    ) {
      const s = sessions.get(url.pathname.split("/").at(-1));
      if (fixture.probe) await fixture.probe();
      const refunded = fixture.sent.reduce(
        (sum, r) => sum + (r.status === "succeeded" ? r.amount : 0),
        0,
      );
      return Response.json({
        ...s,
        payment_intent: {
          id: "pi_1234",
          status: "succeeded",
          latest_charge: {
            object: "charge",
            id: "ch_1234",
            paid: true,
            livemode: true,
            captured: true,
            disputed: !!fixture.dispute,
            currency: s.currency,
            amount_captured: s.amount_total,
            amount_refunded: refunded + (fixture.external ?? 0),
            payment_intent: "pi_1234",
          },
        },
      });
    }
    if (init.method === "GET") {
      const row = sessions.get(url.pathname.split("/").at(-1));
      return row ? Response.json(row) : Response.json({}, { status: 404 });
    }
    const id = (stripe ? "cs_live_" : "PL") + random();
    const attempt = init.headers["Idempotency-Key"];
    assert.match(attempt, /^[a-f0-9-]{36}$/);
    const body = stripe
      ? Object.fromEntries(new URLSearchParams(init.body))
      : JSON.parse(init.body);
    const row = stripe
      ? {
          id,
          object: "checkout.session",
          mode: "payment",
          livemode: true,
          metadata: {
            payrako_attempt: body["metadata[payrako_attempt]"],
            payrako_account: body["metadata[payrako_account]"],
          },
          client_reference_id: body.client_reference_id,
          amount_total: Number(body["line_items[0][price_data][unit_amount]"]),
          currency: body["line_items[0][price_data][currency]"],
          payment_status: "unpaid",
          status: "open",
          url: "https://checkout.stripe.com/c/pay/" + id + "#private",
        }
      : { id, ...body, status: "active", url: "https://eu.adyen.link/" + id };
    if (stripe) {
      assert.equal(url.pathname, "/v1/checkout/sessions");
      assert.equal(row.metadata.payrako_attempt, attempt);
      assert.equal(
        body["payment_intent_data[metadata][payrako_id]"],
        row.client_reference_id,
      );
      assert.equal(
        body["payment_intent_data[metadata][payrako_account]"],
        storeId,
      );
      assert.equal(body.cancel_url, "https://shop.example.org/error");
      assert.equal(body.success_url, "https://shop.example.org/paid");
    } else {
      assert.equal(url.pathname, "/checkout/v72/paymentLinks");
      assert.equal(row.reusable, false);
      assert.equal(row.manualCapture, false);
      assert.equal(body.returnUrl, "https://shop.example.org/paid");
    }
    if (state.unsafe) row.url = "https://lookalike.example/" + id;
    sessions.set(id, row);
    if (state.billing) state.enrollment = body;
    state.last = row;
    if (state.postFailure)
      return Response.json({ message: apiKey }, { status: state.postFailure });
    if (state.timeout) throw Error("no reply");
    return Response.json(row);
  });
  function paid(row = state.last) {
    Object.assign(
      row,
      stripe
        ? { status: "complete", payment_status: "paid", url: null }
        : { status: "completed" },
    );
  }
  function notification(row = state.last) {
    const headers = { "Content-Type": "application/json" };
    const t = Math.floor(Date.now() / 1000);
    if (stripe) {
      const body = JSON.stringify(
        {
          id: "evt_" + random(),
          object: "event",
          livemode: true,
          type: "checkout.session.completed",
          data: { object: row },
        },
        null,
        2,
      );
      headers["Stripe-Signature"] =
        "t=" +
        t +
        ",v1=" +
        createHmac("sha256", webhookSecret)
          .update(t + "." + body)
          .digest("hex");
      return { headers, body };
    }
    const pspReference = row.pspReference ?? randomUUID();
    const signature = createHmac("sha256", Buffer.from(webhookSecret, "hex"))
      .update(
        [
          pspReference,
          "",
          merchantAccount,
          row.reference,
          row.amount.value,
          row.amount.currency,
          "AUTHORISATION",
          "true",
        ].join(":"),
      )
      .digest("base64");
    const item = {
      pspReference,
      merchantAccountCode: merchantAccount,
      merchantReference: row.reference,
      amount: row.amount,
      eventDate: new Date().toISOString(),
      eventCode: "AUTHORISATION",
      success: "true",
      additionalData: { paymentLinkId: row.id, hmacSignature: signature },
    };
    return {
      headers,
      body: JSON.stringify({
        live: "true",
        notificationItems: [{ NotificationRequestItem: item }],
      }),
    };
  }
  return {
    provider,
    keys,
    adapter,
    state,
    paid,
    notification,
    calls,
    sessions,
    webhookSecret,
    storeId,
  };
}
