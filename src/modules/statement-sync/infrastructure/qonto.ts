import { z } from "zod";
import { assert } from "../../../shared-kernel/rules";
import type { Credit } from "../../settlements/public-api";
import { windowFor, Transient } from "../domain/source";
import type { ReadSource } from "../application/ports";
import { json, type Get } from "./http";
const schema = z.object({
  transactions: z
    .array(
      z.object({
        id: z.uuid(),
        bank_account_id: z.uuid(),
        status: z.enum(["completed", "reversed"]),
        side: z.literal("credit"),
        amount_cents: z.int(),
        currency: z.string(),
        reference: z.string().nullish(),
        settled_at: z.iso.datetime({ offset: true }).nullable(),
      }),
    )
    .max(100),
  meta: z.object({
    current_page: z.int(),
    next_page: z.int().nullable(),
    total_count: z.int().min(0),
  }),
});
const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
export const qonto =
  (get: Get): ReadSource =>
  async ({ source, now }, keys) => {
    const { start, until, more } = windowFor(source, now);
    const credits: Credit[] = [],
      reversals: string[] = [];
    const ids = new Set<string>();
    let expected: number | undefined;
    for (let page = 1; ; page++) {
      const url = new URL("https://thirdparty.qonto.com/v2/transactions");
      url.search = new URLSearchParams({
        bank_account_id: keys.account,
        side: "credit",
        updated_at_from: iso(start),
        updated_at_to: iso(until),
        page: String(page),
        per_page: "100",
        sort_by: "updated_at:asc",
      }).toString();
      url.searchParams.append("status[]", "completed");
      url.searchParams.append("status[]", "reversed");
      const { transactions, meta } = schema.parse(
        json(await get(url, { Authorization: keys.login + ":" + keys.secret })),
      );
      expected ??= meta.total_count;
      assert(expected <= 1500, "sync_large");
      if (meta.current_page !== page || expected !== meta.total_count)
        throw new Transient("sync_remote");
      for (const tx of transactions) {
        assert(tx.bank_account_id === keys.account, "sync_account");
        if (ids.has(tx.id)) throw new Transient("sync_remote");
        ids.add(tx.id);
        const entry = "qt:" + tx.id;
        if (tx.status === "reversed") {
          reversals.push(entry);
          continue;
        }
        assert(
          tx.settled_at &&
            tx.amount_cents > 0 &&
            (tx.currency === "EUR" || tx.currency === "USD"),
          "sync_format",
        );
        const ref = tx.reference?.trim();
        credits.push({
          entry,
          amount: tx.amount_cents,
          currency: tx.currency,
          date: new Date(tx.settled_at).toISOString().slice(0, 10),
          reference:
            ref && /^[a-z0-9][a-z0-9_.:/-]{0,127}$/i.test(ref) ? ref : null,
        });
      }
      if (meta.next_page === null) break;
      assert(
        meta.next_page === page + 1 && transactions.length > 0,
        "sync_sequence",
      );
    }
    if (ids.size !== expected) throw new Transient("sync_remote");
    return {
      next: until,
      more,
      reversals,
      statement: credits.length ? { source: "bank", credits } : undefined,
    };
  };
