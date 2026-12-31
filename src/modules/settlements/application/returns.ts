import { reconcile, type Pair, type LoadedLine } from "../domain/model";
import {
  trace,
  type ReturnFilter,
  type Subject,
  type Page,
} from "../domain/returns";
export interface ReturnRead {
  subjects(q: ReturnFilter): Promise<Subject[]>;
  matches(
    ids: string[],
  ): Promise<{ refundId: string; count: number; payoutId: string | null }[]>;
  payouts(ids: string[]): Promise<Pair[]>;
  lines(ids: string[]): Promise<Map<string, LoadedLine[]>>;
}
export async function reviewReturns(
  store: ReturnRead,
  q: ReturnFilter,
): Promise<Page> {
  const rows = await store.subjects(q);
  const more = rows.length > q.limit;
  if (more) rows.pop();
  const ids = rows.flatMap((x) => (x.refund ? [x.refund.id] : []));
  const hits = ids.length ? await store.matches(ids) : [];
  const index = new Map(hits.map((hit) => [hit.refundId, hit]));
  const groups = [
    ...new Set(hits.flatMap((x) => (x.payoutId ? [x.payoutId] : []))),
  ];
  const batches = groups.length ? await store.payouts(groups) : [];
  const items = groups.length
    ? await store.lines(groups)
    : new Map<string, LoadedLine[]>();
  const reviews = new Map(
    batches.map((p) => [p.id, reconcile(p, items.get(p.id) ?? [])]),
  );
  return {
    data: rows.map((row) => {
      const hit = row.refund && index.get(row.refund.id);
      return trace(
        row,
        hit?.count ?? 0,
        hit?.payoutId ? reviews.get(hit.payoutId) : undefined,
      );
    }),
    nextCursor: more ? rows.at(-1)!.id : null,
  };
}

export class MerchantReconciliation {
  constructor(
    private readonly read: (key: string, query: ReturnFilter) => Promise<Page>,
  ) {}
  async list(key: string, query: ReturnFilter) {
    const page = await this.read(key, query);
    // Raw bank entry identifiers belong to the merchant console.
    for (const r of page.data)
      if (r.settlement?.bank) delete r.settlement.bank.entry;
    return page;
  }
}
