import { assert } from "../../../shared-kernel/rules";
import type { DB } from "../../../platform/postgres";
import type { Account, Incoming } from "../domain/model";
import { persist, verifyAccount } from "../application/service";
import { fingerprint, normalize } from "./statements";
import { settlementStore } from "./postgres";

type Seen = { key: string; retired: boolean; changed: boolean; id: string };
// Compare the complete normalized fact, even when an earlier import grouped it
// differently. A new statement cannot replace existing or withdrawn evidence.
async function compare(
  db: DB,
  tenant: string,
  data: Incoming,
): Promise<Seen[]> {
  if (data.source === "bank") {
    return (
      await db.query<Seen>(
        `SELECT c.entry_id AS key,c.retired,c.id,
    c.source_changed OR (c.amount,c.currency,c.booked_on,c.reference)
     IS DISTINCT FROM (s.amount,s.currency,s.date,s.reference) AS changed
   FROM jsonb_to_recordset($2) s(entry text,amount bigint,currency text,date date,reference text)
   JOIN settlement_credits c ON c.tenant=$1 AND c.entry_id=s.entry`,
        [tenant, JSON.stringify(data.credits)],
      )
    ).rows;
  }
  return (
    await db.query<Seen>(
      `SELECT p.payout AS key,p.retired,p.id,
   p.source_changed OR (p.currency,p.reference,p.paid_on,p.declared) IS DISTINCT FROM (s.currency,s.reference,s.date,s.declared)
   OR EXISTS (SELECT 1 FROM (
      SELECT item,kind,payment_ref,gross,fee,net,refund_ref,original_ref FROM settlement_items i WHERE i.tenant=p.tenant AND i.payout_id=p.id
   ) old FULL JOIN jsonb_to_recordset(s.items) n(item text,kind text,"paymentRef" text,gross bigint,fee bigint,net bigint,"refundRef" text,"originalRef" text)
     ON old.item=n.item
     WHERE (old.item,old.kind,old.payment_ref,old.gross,old.fee,old.net,old.refund_ref,old.original_ref)
       IS DISTINCT FROM (n.item,n.kind,n."paymentRef",n.gross,n.fee,n.net,n."refundRef",n."originalRef")) AS changed
   FROM jsonb_to_recordset($4) s(payout text,currency text,date date,reference text,declared bigint,items jsonb)
   JOIN settlement_payouts p ON p.tenant=$1 AND p.provider=$2 AND p.store_id=$3 AND p.payout=s.payout`,
      [tenant, data.provider, data.store, JSON.stringify(data.batches)],
    )
  ).rows;
}

export async function synchronize(
  db: DB,
  tenant: string,
  actor: string,
  source: string,
  account: Account | null,
  input: Incoming | undefined,
  reversals: string[] = [],
) {
  const store = settlementStore(db, tenant, actor);
  if (account) await verifyAccount(store, account);
  const data = input && normalize(input);
  if (data)
    assert(
      data.source === "bank"
        ? !account
        : account &&
            data.store === account.store &&
            data.provider === account.provider,
      "sync_account",
    );
  const seen = data ? await compare(db, tenant, data) : [];
  const changed = seen.filter((s) => !s.retired && s.changed).map((s) => s.id);
  if (changed.length || reversals.length) {
    const flagged = account
      ? await db.query(
          `UPDATE settlement_payouts SET source_changed=true
   WHERE tenant=$1 AND provider=$2 AND store_id=$3 AND NOT retired AND (id=ANY($4::uuid[]) OR payout=ANY($5))`,
          [tenant, account.provider, account.store, changed, reversals],
        )
      : await db.query(
          `UPDATE settlement_credits SET source_changed=true
    WHERE tenant=$1 AND NOT retired AND (id=ANY($2::uuid[]) OR entry_id=ANY($3))`,
          [tenant, changed, reversals],
        );
    // Record a conflict, but never advance the cursor or partially ingest its window.
    if (flagged.rowCount) return { added: 0, ignored: 0, conflict: true };
  }
  const skipped = new Set(seen.map((s) => s.key));
  const ignored = skipped.size;
  const empty = { added: 0, ignored, conflict: false };
  if (!data) return empty;
  let added: number;
  if (data.source === "bank") {
    data.credits = data.credits.filter((c) => !skipped.has(c.entry));
    added = data.credits.length;
  } else {
    data.batches = data.batches.filter((b) => !skipped.has(b.payout));
    added = data.batches.length;
  }
  if (!added) return empty;
  const digest = fingerprint(tenant, data);
  const prepared = await store.resolve(data);
  const id = await persist(store, prepared, digest, "synchronized", source);
  return { id, added, ignored, conflict: false };
}
