import Stripe from "stripe";
import { z } from "zod";
import { assert } from "../../../shared-kernel/rules";
import {
  stripeItem,
  type Batch,
  type Line,
} from "../../settlements/public-api";
import { windowFor } from "../domain/source";
import type { ReadSource } from "../application/ports";
import { json, type Get } from "./http";

const id = z.string().regex(/^[a-zA-Z0-9_]{1,128}$/);
const payout = z.object({
  id,
  livemode: z.literal(true),
  automatic: z.boolean(),
  amount: z.int(),
  currency: z.string(),
  arrival_date: z.int(),
  status: z.enum(["paid", "pending", "in_transit", "failed", "canceled"]),
  reconciliation_status: z.string().nullish(),
  trace_id: z.object({ value: z.string().nullish() }).nullish(),
});
const object = z.object({
  id,
  metadata: z.record(z.string(), z.string()).nullish(),
  charge: id.nullish(),
});
const transaction = z.object({
  id,
  currency: z.string(),
  amount: z.int(),
  fee: z.int(),
  net: z.int(),
  reporting_category: z.string(),
  source: z.union([object, id]).nullable(),
});

export const stripe =
  (get: Get): ReadSource =>
  async ({ source, now }, keys) => {
    const { start, until, more } = windowFor(source, now);
    async function api(path: string, params: Record<string, string> = {}) {
      const url = new URL("https://api.stripe.com/v1/" + path);
      url.search = new URLSearchParams(params).toString();
      return json(
        await get(url, {
          Authorization: "Bearer " + keys.secret,
          "Stripe-Version": Stripe.API_VERSION,
        }),
      );
    }
    const account = z
      .object({ id, object: z.literal("account") })
      .parse(await api("account"));
    assert(account.id === source.store, "sync_account");
    async function list<T extends { id: string }>(
      path: string,
      params: Record<string, string>,
      schema: z.ZodType<T>,
      limit: number,
    ) {
      const result: T[] = [];
      const seen = new Set<string>();
      let cursor = "";
      for (;;) {
        const data = await api(path, {
          ...params,
          limit: "100",
          ...(cursor ? { starting_after: cursor } : {}),
        });
        const page = z
          .object({
            object: z.literal("list"),
            data: z.array(schema),
            has_more: z.boolean(),
          })
          .parse(data);
        for (const item of page.data) {
          assert(!seen.has(item.id), "sync_sequence");
          seen.add(item.id);
          cursor = item.id;
          result.push(item);
          assert(result.length <= limit, "sync_large");
        }
        if (!page.has_more) return result;
        assert(page.data.length > 0, "sync_sequence");
      }
    }
    const payouts = await list(
      "payouts",
      { "arrival_date[gte]": String(start), "arrival_date[lt]": String(until) },
      payout,
      100,
    );
    const batches: Batch[] = [],
      reversals: string[] = [];
    let waiting = false,
      rows = 0;
    for (const p of payouts) {
      assert(
        p.arrival_date >= start && p.arrival_date < until,
        "sync_sequence",
      );
      if (!p.automatic) continue;
      if (p.status === "failed" || p.status === "canceled") {
        reversals.push(p.id);
        continue;
      }
      if (p.status !== "paid" || p.reconciliation_status === "in_progress") {
        waiting = true;
        continue;
      }
      const currency = p.currency.toUpperCase();
      assert(
        p.reconciliation_status === "completed" &&
          (currency === "EUR" || currency === "USD" || currency === "XOF"),
        "sync_format",
      );
      const items: Line[] = [];
      const facts = await list(
        "balance_transactions",
        { payout: p.id, "expand[]": "data.source" },
        transaction,
        1500 - rows,
      );
      assert(facts.length, "sync_format");
      rows += facts.length;
      for (const tx of facts) {
        assert(tx.currency === p.currency, "sync_format");
        const refund = tx.reporting_category === "refund";
        let src = typeof tx.source === "object" ? tx.source : null;
        if (
          refund &&
          typeof tx.source === "string" &&
          tx.source.startsWith("re_")
        ) {
          src = object.parse(await api("refunds/" + tx.source));
          assert(src.id === tx.source, "sync_account");
        }
        const charge =
          src?.charge ??
          (typeof tx.source === "string" && tx.source.startsWith("ch_")
            ? tx.source
            : null);
        const evidence = charge
          ? object.parse(await api("charges/" + charge))
          : src;
        if (charge) assert(evidence?.id === charge, "sync_account");
        const meta = evidence?.metadata;
        if (meta?.payrako_account)
          assert(meta.payrako_account === account.id, "sync_account");
        if (refund && src?.metadata?.payrako_id && meta?.payrako_id)
          assert(src.metadata.payrako_id === meta.payrako_id, "sync_account");
        items.push(
          stripeItem(tx.reporting_category, {
            item: tx.id,
            paymentRef:
              meta?.payrako_id || (refund && src?.metadata?.payrako_id) || null,
            refundRef: refund ? src?.id : undefined,
            originalRef: refund ? (charge ?? undefined) : undefined,
            gross: tx.amount,
            fee: tx.fee,
            net: tx.net,
          }),
        );
      }
      batches.push({
        payout: p.id,
        reference: p.trace_id?.value || p.id,
        date: new Date(p.arrival_date * 1000).toISOString().slice(0, 10),
        currency,
        declared: p.amount,
        items,
      });
    }
    return {
      next: waiting ? source.position : until,
      waiting,
      more: !waiting && more,
      reversals,
      statement: batches.length
        ? { source: "stripe", provider: "stripe", store: account.id, batches }
        : undefined,
    };
  };
