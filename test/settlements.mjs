import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseStatement,
  minor,
} from "../dist/modules/settlements/infrastructure/statements.js";
import {
  expectedFee,
  figures,
  reconcile,
} from "../dist/modules/settlements/domain/model.js";
import * as fc from "fast-check";
const common = { provider: "stripe", store: "acct_fixture" };
const header =
  "automatic_payout_id,automatic_payout_effective_at,balance_transaction_id,currency,reporting_category,gross,fee,net,payment_metadata[payrako_id],payment_metadata[payrako_account]";
const stripe = (rows) =>
  parseStatement({ source: "stripe", ...common, csv: header + "\n" + rows });
const adyenHeader =
  "Merchant Account,Batch Number,Type,Modification Reference,Creation Date,Net Currency,Net Debit (NC),Net Credit (NC),Gross Currency,Gross Credit (GC),Gross Debit (GC),Commission (NC),Markup (NC),Scheme Fees (NC),Interchange (NC),Merchant Reference";
const adyen = (rows) =>
  parseStatement({
    source: "adyen",
    provider: "adyen",
    store: "Boutique",
    csv: adyenHeader + "\n" + rows,
  });
test("currency exponents, exact half-up commission and signed money without rounding input", () => {
  assert.equal(minor("0,09", "EUR"), 9);
  assert.equal(minor("-1.20", "USD"), -120);
  assert.equal(minor("120.00", "XOF"), 120);
  for (const bad of [
    "1.011",
    "1e3",
    "1,000.00",
    " 2",
    "NaN",
    "",
    "9".repeat(13),
  ])
    assert.throws(() => minor(bad, "EUR"));
  assert.throws(() => minor("12.01", "XOF"));
  assert.equal(expectedFee(100, { bps: 150, fixed: 2 }), 4);
  fc.assert(
    fc.property(
      fc.integer({ min: 1, max: 1e9 }),
      fc.integer({ min: 0, max: 10000 }),
      (amount, bps) => {
        const rounded = expectedFee(amount, { bps, fixed: 1 }) - 1;
        const delta = rounded * 10000 - amount * bps;
        assert.ok(delta <= 5000 && delta > -5000);
      },
    ),
  );
});
test("Stripe itemized CSV groups payouts and separates refunds, fees and adjustments", () => {
  const file = stripe(
    "po1,2026-03-30 11:00:00,t1,eur,charge,10.00,0.20,9.80,p1,acct_fixture\npo1,2026-03-30,t2,eur,refund,-2,0,-2,p1,acct_fixture\npo1,2026-03-30,t3,eur,fee,-0.50,0,-0.50,,\npo2,2026-03-31,t4,usd,charge,10,0,10,p2,acct_fixture",
  );
  assert.equal(file.batches.length, 2);
  assert.deepEqual(figures(file.batches[0].items), {
    gross: 1000,
    fees: 70,
    adjustments: -200,
    net: 730,
  });
  assert.equal(file.batches[1].declared, 1000);
  const traced = {
    source: "stripe",
    ...common,
    csv:
      header +
      ",trace_id\npo1,2026-03-30,t1,eur,charge,10,0,10,p1,acct_fixture,TRACE-1",
  };
  assert.equal(parseStatement(traced).batches[0].reference, "TRACE-1");
  assert.throws(
    () =>
      parseStatement({
        ...traced,
        csv:
          traced.csv +
          "\npo1,2026-03-30,t2,eur,charge,10,0,10,p2,acct_fixture,TRACE-2",
      }),
    /settlement_format/,
  );
  assert.throws(
    () => stripe("po1,2026-03-30garbage,t1,eur,charge,10,0,10,p1,acct_fixture"),
    /settlement_format/,
  );
  assert.throws(
    () => stripe("po1,2026-03-30,t1,eur,charge,10,0,10,p1,other"),
    /settlement_account/,
  );
  assert.throws(
    () => stripe("po1,2026-03-30,t1,eur,opening_balance,10,0,10,p1,"),
    /settlement_unsupported/,
  );
});
test("Adyen handles quoted MerchantPayout and split fees without double counting", () => {
  const settled =
    "Boutique,4,Settled,ref1,2026-08-04,EUR,,9.70,EUR,10.00,,,0.10,0.05,0.15,p1";
  const paid =
    'Boutique,4,MerchantPayout,"TX4313726XT batch 4, Boutique",2026-08-05 13:00:00,EUR,9.70,,,,,,,,,';
  const file = adyen(settled + "\n" + paid);
  assert.equal(file.batches[0].reference, "TX4313726XT");
  assert.equal(file.batches[0].items[0].fee, 30);
  assert.equal(file.batches[0].declared, 970);
  assert.throws(() => adyen(settled));
  assert.throws(
    () => adyen(settled.replace("EUR,10", "USD,10") + "\n" + paid),
    /settlement_currency/,
  );
  assert.throws(
    () => adyen(settled.replace("Boutique", "other") + "\n" + paid),
    /settlement_account/,
  );
});
test("per-payment mismatches cannot cancel out in a balanced batch", () => {
  const p = {
    date: "2026-04-03",
    currency: "EUR",
    rate: { fixed: 1, bps: 100 },
    credit: { amount: 196, date: "2026-04-04", currency: "EUR" },
    gross: 200,
    adjustments: 0,
    fees: 4,
    net: 196,
    declared: 196,
  };
  const lines = [1, 3].map((fee) => ({
    kind: "payment",
    gross: 100,
    fee,
    net: 100 - fee,
    payment: { status: "confirmed", amount: 100, currency: "EUR" },
  }));
  const report = reconcile(p, lines);
  assert.equal(report.feeDelta, 0);
  assert.deepEqual(report.issues, ["fee"]);
  assert.equal(report.status, "review");
  assert.ok(
    reconcile({ ...p, rate: null }, lines).issues.includes("missing_rate"),
  );
  assert.ok(
    reconcile(
      { ...p, credit: { ...p.credit, date: "2026-06-05" } },
      lines,
    ).issues.includes("bank_date"),
  );
  assert.ok(
    reconcile(
      { ...p, credit: { ...p.credit, currency: "USD" } },
      lines,
    ).issues.includes("bank_currency"),
  );
  assert.ok(
    reconcile(
      { ...p, credit: { ...p.credit, amount: 195 } },
      lines,
    ).issues.includes("bank_amount"),
  );
});
test("bank statements reject duplicated headers, malformed dates, formulas, non-credits and unsupported currencies", () => {
  const head = "entry_id,booked_on,currency,amount,reference";
  const bank = (csv) => parseStatement({ source: "bank", csv });
  const row = "entry1,2026-02-25,EUR,2.51,po1";
  for (const bad of [
    row.replace("02-25", "02-31"),
    row.replace("EUR", "JPY"),
    row.replace("2.51", "-1"),
    row.replace("po1", "=X1"),
    row + "\n" + row,
    row + ",extra",
  ])
    assert.throws(() => bank(head + "\n" + bad));
  assert.throws(() => bank(head + ",amount\n" + row + ",1"));
  assert.equal(
    bank(
      "\uFEFF" +
        head.replaceAll(",", ";") +
        "\r\n" +
        row.replaceAll(",", ";").replace("2.51", "2,51"),
    ).credits[0].amount,
    251,
  );
});

test("standalone fees require review even when totals balance and a payment contract exists", () => {
  const batch = {
    date: "2026-02-10",
    credit: { date: "2026-02-10", amount: 98, currency: "EUR" },
    currency: "EUR",
    rate: { fixed: 0, bps: 100 },
    gross: 100,
    fees: 2,
    adjustments: 0,
    net: 98,
    declared: 98,
  };
  const report = reconcile(batch, [
    {
      kind: "payment",
      gross: 100,
      net: 99,
      fee: 1,
      payment: { amount: 100, currency: "EUR", status: "confirmed" },
    },
    { kind: "fee", gross: 0, net: -1, fee: 1 },
  ]);
  assert.equal(report.status, "review");
  assert.deepEqual(report.issues, ["unpriced_fee"]);
});

test("return reconciliation: native refund ID and original charge stay distinct from the statement row", () => {
  const stripeFile = parseStatement({
    source: "stripe",
    ...common,
    csv:
      header +
      ",source_id,charge_id\n" +
      "po1,2026-03-30,t1,eur,charge,10,0,10,p1,acct_fixture,ch_a,ch_a\n" +
      "po1,2026-03-30,t2,eur,refund,-2,0,-2,p1,acct_fixture,re_a,ch_a",
  });
  const [payment, refund] = stripeFile.batches[0].items;
  assert.equal(payment.refundRef, undefined);
  assert.equal(refund.item, "t2");
  assert.equal(refund.refundRef, "re_a");
  assert.equal(refund.originalRef, "ch_a");
  const adyenFile = parseStatement({
    source: "adyen",
    provider: "adyen",
    store: "Boutique",
    csv:
      adyenHeader +
      ",Psp Reference\n" +
      "Boutique,4,Settled,ref1,2026-08-04,EUR,,9.70,EUR,10.00,,,0.10,0.05,0.15,p1,orig\n" +
      "Boutique,4,Refunded,ref2,2026-08-04,EUR,1.00,,EUR,,1.00,,,,,p1,orig\n" +
      "Boutique,4,MerchantPayout,TX4313726XT,2026-08-05,EUR,8.70,,,,,,,,,,",
  });
  const debit = adyenFile.batches[0].items[1];
  assert.equal(debit.refundRef, "ref2");
  assert.equal(debit.originalRef, "orig");
});
