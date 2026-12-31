import { reviewReturns } from "./returns";
import { assert } from "../../../shared-kernel/rules";
import {
  figures,
  integer,
  reconcile,
  type Account,
  type Currency,
  type Rate,
} from "../domain/model";
import {
  size,
  type Store,
  type Options,
  type FileInput,
  type Query,
  type Import,
} from "./ports";

function preview(data: Import) {
  const totals = new Map<
    Currency,
    { currency: Currency; amount: number; fees: number; count: number }
  >();
  function add(currency: Currency, amount: number, fees = 0) {
    const total = totals.get(currency) ?? {
      currency,
      amount: 0,
      fees: 0,
      count: 0,
    };
    total.amount = integer(total.amount + amount);
    total.fees = integer(total.fees + fees);
    total.count++;
    totals.set(currency, total);
  }
  let unknown = 0,
    rows = 0;
  const sample: {
    reference: string;
    date: string;
    amount: number;
    currency: Currency;
  }[] = [];
  if (data.source === "bank") {
    rows = data.credits.length;
    for (const c of data.credits) {
      add(c.currency, c.amount);
      sample.push({
        reference: c.entry,
        date: c.date,
        currency: c.currency,
        amount: c.amount,
      });
    }
  } else
    for (const b of data.batches) {
      const f = figures(b.items);
      add(b.currency, b.declared, f.fees);
      rows += b.items.length;
      unknown += b.items.filter(
        (l) =>
          !l.payment && ["payment", "refund", "chargeback"].includes(l.kind),
      ).length;
      sample.push({
        reference: b.payout,
        date: b.date,
        currency: b.currency,
        amount: b.declared,
      });
    }
  return {
    rows,
    unknown,
    totals: [...totals.values()],
    sample: sample.slice(0, 5),
  };
}
export async function verifyAccount(store: Store, account: Account) {
  const accounts = await store.accounts();
  assert(
    accounts.some(
      (a) => a.provider === account.provider && a.store === account.store,
    ),
    "settlement_account",
  );
}
export type Change =
  | { action: "rate"; rate: Rate }
  | { action: "retire"; kind: "rate" | "import"; id: string; reason: string }
  | { action: "link"; id: string; credit: string | null; reason: string };
export class Settlements {
  constructor(private readonly options: Options) {}
  async statement(tenant: string, file: FileInput, expected?: string) {
    const source = this.options.parse(file);
    const digest = this.options.fingerprint(tenant, source);
    const run = expected ? this.options.run : this.options.read;
    return run(tenant, async ({ paused, store }) => {
      assert(!paused, "tenant_suspended");
      if (source.source !== "bank") await verifyAccount(store, source);
      const retired = await store.latestRetired(digest);
      const proof = retired
        ? this.options.fingerprint(tenant + ":" + retired, source)
        : digest;
      assert(!expected || proof === expected, "stale_version");
      const existing = await store.find(digest);
      if (existing) return { kind: "saved", id: existing, duplicate: true };
      const data = await store.resolve(source);
      const view = preview(data);
      if (!expected) return { kind: "preview", digest: proof, ...view };
      const id = await persist(store, data, digest, "import");
      return { kind: "saved", id, duplicate: false };
    });
  }
  snapshot(tenant: string, q: Query) {
    return this.options.read(tenant, async ({ paused, store }) => {
      const accounts = await store.accounts();
      const summary = await store.summary(q);
      for (const value of Object.values(summary.totals)) integer(value);
      let more: boolean;
      if (q.section === "refunds") {
        const page = await reviewReturns(store.returns, {
          ...q,
          offset: q.page * size,
          limit: size,
        });
        summary.refunds = page.data;
        more = page.nextCursor !== null;
      } else {
        const list = summary[q.section === "bank" ? "credits" : q.section];
        more = list.length > size;
        if (more) list.pop();
      }
      const lines = await store.lines(summary.payouts.map((p) => p.id));
      return {
        ...summary,
        kind: "snapshot",
        paused,
        accounts,
        more,
        payouts: summary.payouts.map((p) => {
          const { lines: items, ...result } = reconcile(
            p,
            lines.get(p.id) ?? [],
          );
          return { ...result, count: items.length };
        }),
      };
    });
  }
  detail(tenant: string, id: string, entry?: string) {
    return this.options.read(tenant, async ({ store }) => {
      const p = await store.payout(id);
      assert(p, "not_found");
      const rows = await store.lines([id]);
      const result = reconcile(p, rows.get(id) ?? []);
      const candidates =
        !p.sourceChanged &&
        !p.manual &&
        (!p.credit || result.issues.includes("bank_date"))
          ? await store.candidates(p, entry)
          : [];
      return { kind: "detail", ...result, candidates };
    });
  }
  change(tenant: string, change: Change) {
    return this.options.run(tenant, async ({ store, paused }) => {
      assert(!paused, "tenant_suspended");
      if (change.action === "rate") {
        await verifyAccount(store, change.rate);
        const id = await store.rule(change.rate);
        await store.audit("rate", id);
      } else if (change.action === "retire") {
        assert(await store.retire(change.kind, change.id), "stale_version");
        await store.audit("retire_" + change.kind, change.id, change.reason);
      } else {
        const p = await store.payout(change.id);
        assert(p, "not_found");
        if (change.credit) {
          assert(
            !p.sourceChanged &&
              !p.manual &&
              (!p.credit || p.credit.id === change.credit),
            "settlement_pair",
          );
          const match = await store.credit(change.credit);
          assert(
            match &&
              !match.changed &&
              (!match.payout || match.id === p.credit?.id) &&
              match.currency === p.currency &&
              match.amount === p.declared,
            "settlement_pair",
          );
        } else assert(p.manual, "stale_version");
        await store.link(p.id, change.credit);
        await store.audit(
          change.credit ? "link" : "unlink",
          p.id,
          change.reason,
          change.credit ?? p.credit?.id,
        );
      }
      return { kind: "ok" };
    });
  }
}

export async function persist(
  store: Store,
  data: Import,
  digest: string,
  action: "import" | "synchronized",
  source?: string,
) {
  const id = await store.save(data, digest);
  await store.audit(action, id, undefined, source);
  return id;
}
