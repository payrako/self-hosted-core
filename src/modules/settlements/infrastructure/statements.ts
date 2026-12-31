import { stripeItem } from "../domain/stripe-item";
import { parse } from "csv-parse/sync";
import { createHash } from "node:crypto";
import { assert, Problem } from "../../../shared-kernel/rules";
import type { Batch, Currency, Line, Incoming } from "../domain/model";
import type { FileInput } from "../application/ports";

type Row = Record<string, string>;
const invalid = "settlement_format";
const token = (s: string) => {
  assert(
    typeof s === "string" && /^[a-z0-9][a-z0-9_.:/-]{0,127}$/i.test(s),
    invalid,
  );
  return s;
};
function date(raw: string, time = false) {
  if (time)
    assert(
      /^20\d{2}-\d{2}-\d{2}(?:[ T](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.test(
        raw,
      ),
      invalid,
    );
  const s = time ? raw.slice(0, 10) : raw;
  assert(
    /^20\d\d-\d\d-\d\d$/.test(s) &&
      Number.isFinite(Date.parse(s)) &&
      new Date(s).toISOString().startsWith(s),
    invalid,
  );
  return s;
}
function unit(raw: string): Currency {
  const c = raw?.toUpperCase();
  assert(c === "XOF" || c === "EUR" || c === "USD", "settlement_currency");
  return c;
}
export function minor(raw: string, c: Currency) {
  assert(typeof raw === "string", "settlement_amount");
  const m = /^(-?)(\d{1,10})(?:[.,](\d{1,2}))?$/.exec(raw);
  assert(m && (c !== "XOF" || !Number(m[3] ?? 0)), "settlement_amount");
  const value =
    c === "XOF"
      ? Number(m[2])
      : Number(m[2]) * 100 + Number((m[3] ?? "").padEnd(2, "0"));
  return m[1] ? -value : value;
}
const positive = (n: number) => {
  assert(n > 0, "settlement_amount");
  return n;
};
const templates = {
  bank: "entry_id,booked_on,currency,amount,reference",
  standard:
    "payout_id,paid_on,currency,transfer_reference,paid_amount,line_id,kind,payment_reference,gross,fee,net",
  stripe:
    "automatic_payout_id,automatic_payout_effective_at,balance_transaction_id,currency,reporting_category,gross,fee,net",
  adyen:
    "Merchant Account,Batch Number,Type,Modification Reference,Creation Date,Net Currency,Net Debit (NC),Net Credit (NC),Gross Currency,Gross Credit (GC),Gross Debit (GC)",
};
function rows({ source, csv }: FileInput): Row[] {
  assert(
    Buffer.byteLength(csv) <= 262144 && !/[\u0000\uFFFD]/.test(csv),
    invalid,
  );
  const delimiter = csv.split(/\r?\n/, 1)[0].includes(";") ? ";" : ",";
  let table: string[][];
  try {
    table = parse(csv, {
      bom: true,
      delimiter,
      trim: true,
      skip_empty_lines: true,
      max_record_size: 16384,
      to: 1502,
    });
  } catch {
    throw new Problem(invalid);
  }
  const [headers, ...values] = table;
  assert(
    headers &&
      headers.length <= 120 &&
      values.length >= 1 &&
      values.length <= 1500 &&
      new Set(headers).size === headers.length,
    invalid,
  );
  assert(
    templates[source].split(",").every((key) => headers.includes(key)),
    invalid,
  );
  return values.map((row) =>
    Object.fromEntries(headers.map((k, i) => [k, row[i].trim()])),
  );
}
const kinds = ["payment", "refund", "chargeback", "fee", "adjustment"];
function line(x: Line): Line {
  assert(kinds.includes(x.kind), "settlement_unsupported");
  if (x.kind === "payment") assert(x.gross > 0, "settlement_amount");
  if (x.kind === "refund" || x.kind === "chargeback")
    assert(x.gross < 0, "settlement_amount");
  if (x.kind === "fee")
    assert(x.gross === 0 && x.fee !== 0, "settlement_amount");
  if (x.paymentRef) token(x.paymentRef);
  if (x.refundRef || x.originalRef) {
    assert(x.kind === "refund" && x.refundRef, invalid);
    token(x.refundRef);
    if (x.originalRef) token(x.originalRef);
  }
  token(x.item);
  return x;
}
function stripeLine(r: Row, c: Currency, store: string) {
  const meta = r["payment_metadata[payrako_account]"];
  assert(!meta || meta === store, "settlement_account");
  return line(
    stripeItem(r.reporting_category, {
      item: r.balance_transaction_id,
      refundRef: r.source_id || undefined,
      originalRef: r.charge_id || undefined,
      paymentRef: r["payment_metadata[payrako_id]"] || null,
      gross: minor(r.gross, c),
      fee: minor(r.fee, c),
      net: minor(r.net, c),
    }),
  );
}
function adyenLine(r: Row, c: Currency) {
  const categories = new Map<string, Line["kind"]>([
    ["Settled", "payment"],
    ["Refunded", "refund"],
    ["Chargeback", "chargeback"],
    ["Fee", "fee"],
  ]);
  const kind = categories.get(r.Type);
  assert(kind, "settlement_unsupported");
  assert(
    !r["Gross Currency"] || unit(r["Gross Currency"]) === c,
    "settlement_currency",
  );
  const read = (key: string) => minor(r[key] || "0", c);
  const net = read("Net Credit (NC)") - read("Net Debit (NC)");
  const gross = read("Gross Credit (GC)") - read("Gross Debit (GC)");
  const split =
    read("Markup (NC)") + read("Scheme Fees (NC)") + read("Interchange (NC)");
  assert(!split || !read("Commission (NC)"), invalid);
  return line({
    kind,
    item: r["Modification Reference"] || r["Psp Reference"],
    paymentRef: r["Merchant Reference"] || null,
    ...(kind === "refund" && r["Modification Reference"]
      ? {
          refundRef: r["Modification Reference"],
          originalRef: r["Psp Reference"] || undefined,
        }
      : {}),
    gross: kind === "fee" ? 0 : gross,
    net,
    fee: kind === "fee" ? -net : read("Commission (NC)") + split,
  });
}
function batches(
  input: Exclude<FileInput, { source: "bank" }>,
  records: Row[],
) {
  const groups = new Map<string, Row[]>();
  for (const r of records) {
    const id = token(
      input.source === "stripe"
        ? r.automatic_payout_id
        : input.source === "adyen"
          ? r["Batch Number"]
          : r.payout_id,
    );
    const group = groups.get(id) ?? [];
    group.push(r);
    groups.set(id, group);
  }
  assert(groups.size <= 100, invalid);
  return [...groups].map(([payout, group]): Batch => {
    const first = group[0];
    if (input.source === "adyen") {
      const transfers = group.filter((r) => r.Type === "MerchantPayout");
      assert(transfers.length === 1 && group.length >= 2, invalid);
      const transfer = transfers[0],
        currency = unit(transfer["Net Currency"]);
      assert(
        group.every((r) => r["Merchant Account"] === input.store),
        "settlement_account",
      );
      assert(
        group.every((r) => unit(r["Net Currency"]) === currency),
        "settlement_currency",
      );
      const reference =
        transfer["Modification Reference"].match(/\bTX[A-Za-z0-9]+XT\b/)?.[0];
      assert(reference, invalid);
      return {
        payout,
        currency,
        reference,
        declared: positive(minor(transfer["Net Debit (NC)"], currency)),
        date: date(transfer["Creation Date"], true),
        items: group
          .filter((r) => r !== transfer)
          .map((r) => adyenLine(r, currency)),
      };
    }
    const currency = unit(first.currency);
    assert(
      group.every((r) => unit(r.currency) === currency),
      "settlement_currency",
    );
    if (input.source === "stripe") {
      const paid = date(first.automatic_payout_effective_at, true);
      assert(
        group.every(
          (r) => date(r.automatic_payout_effective_at, true) === paid,
        ),
        invalid,
      );
      const traceIds = new Set(group.map((r) => r.trace_id).filter(Boolean));
      assert(traceIds.size <= 1, invalid);
      const trace = traceIds.values().next().value;
      const items = group.map((r) => stripeLine(r, currency, input.store));
      return {
        payout,
        reference: trace ? token(trace) : payout,
        date: paid,
        currency,
        items,
        declared: positive(items.reduce((sum, r) => sum + r.net, 0)),
      };
    }
    const declared = positive(minor(first.paid_amount, currency)),
      reference = token(first.transfer_reference);
    assert(
      group.every(
        (r) =>
          r.paid_on === first.paid_on &&
          r.transfer_reference === reference &&
          minor(r.paid_amount, currency) === declared,
      ),
      invalid,
    );
    return {
      payout,
      reference,
      date: date(first.paid_on),
      currency,
      declared,
      items: group.map((r) =>
        line({
          kind: r.kind as Line["kind"],
          item: r.line_id,
          paymentRef: r.payment_reference || null,
          ...(r.refund_reference ? { refundRef: r.refund_reference } : {}),
          ...(r.original_reference
            ? { originalRef: r.original_reference }
            : {}),
          gross: minor(r.gross, currency),
          fee: minor(r.fee, currency),
          net: minor(r.net, currency),
        }),
      ),
    };
  });
}
function unique(ids: string[]) {
  assert(new Set(ids).size === ids.length, "settlement_duplicate");
}
export function parseStatement(input: FileInput): Incoming {
  const records = rows(input);
  if (input.source === "bank") {
    const credits = records.map((r) => {
      const currency = unit(r.currency);
      return {
        currency,
        entry: token(r.entry_id),
        date: date(r.booked_on),
        amount: positive(minor(r.amount, currency)),
        reference: r.reference ? token(r.reference) : null,
      };
    });
    return normalize({ source: "bank", credits });
  }
  assert(
    input.source === "standard" || input.source === input.provider,
    "settlement_account",
  );
  const list = batches(input, records);
  return normalize({
    source: input.source,
    provider: input.provider,
    store: input.store,
    batches: list,
  });
}
export function normalize(data: Incoming): Incoming {
  if (data.source === "bank") {
    const { credits } = data;
    assert(credits.length > 0 && credits.length <= 1500, invalid);
    for (const c of credits) {
      token(c.entry);
      date(c.date);
      unit(c.currency);
      assert(
        Number.isSafeInteger(c.amount) && c.amount > 0,
        "settlement_amount",
      );
      if (c.reference !== null) token(c.reference);
    }
    unique(credits.map((c) => c.entry));
    credits.sort((a, b) => a.entry.localeCompare(b.entry, "en"));
  } else {
    const list = data.batches;
    assert(list.length > 0 && list.length <= 100, invalid);
    unique(list.map((p) => token(p.payout)));
    const items = list.flatMap((p) => p.items);
    assert(items.length <= 1500, invalid);
    unique(items.map((i) => i.item));
    list.sort((a, b) => a.payout.localeCompare(b.payout, "en"));
    for (const batch of list) {
      token(batch.reference);
      date(batch.date);
      unit(batch.currency);
      assert(
        batch.items.length &&
          Number.isSafeInteger(batch.declared) &&
          batch.declared > 0,
        "settlement_amount",
      );
      for (const item of batch.items) {
        assert(
          [item.gross, item.fee, item.net].every(Number.isSafeInteger),
          "settlement_amount",
        );
        line(item);
      }
      batch.items.sort((a, b) => a.item.localeCompare(b.item, "en"));
    }
  }
  return data;
}
export const fingerprint = (tenant: string, data: Incoming) =>
  createHash("sha256")
    .update(JSON.stringify([tenant, data]))
    .digest("hex");
