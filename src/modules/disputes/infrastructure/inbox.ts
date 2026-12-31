import type { DB } from "../../../platform/postgres";
import type { DisputeNotice, Projection } from "../../connectors/public-api";
import type { MerchantSession } from "../../live-collections/public-api";
import type { Identity, Store } from "../application/live-ports";
import { select, record } from "./revisions";
import { actionable, merge, type Docket } from "../domain/live";
export async function receive(
  db: DB,
  tenant: string,
  provider: string,
  store: string,
  n: DisputeNotice,
) {
  const { external, original, amount, currency, eventId, event } = n;
  const saved = await db.query(
    `INSERT INTO live_dispute_receipts(tenant,provider,store_id,external_id,event_id,event)
 VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
    [tenant, provider, store, external, eventId, event],
  );
  if (!saved.rowCount) return;
  // A later receipt invalidates stale in-flight lookups without trusting PSP delivery order.
  await db.query(
    `INSERT INTO live_dispute_inbox AS i(tenant,provider,store_id,external_id,original_id,amount,currency,next_check)
 VALUES($1,$2,$3,$4,$5,$6,$7,clock_timestamp())
 ON CONFLICT(tenant,provider,store_id,external_id) DO UPDATE SET
 conflict=i.conflict OR (i.original_id,i.amount,i.currency) IS DISTINCT FROM (EXCLUDED.original_id,EXCLUDED.amount,EXCLUDED.currency),
 lease=NULL,attempts=0,next_check=clock_timestamp()`,
    [tenant, provider, store, external, original, amount, currency],
  );
}
const where = "tenant=$1 AND provider=$2 AND store_id=$3 AND external_id=$4";
const args = (c: Identity) => [c.tenant, c.provider, c.store, c.external];
export const due = `SELECT i.tenant,i.provider,i.store_id AS store,i.external_id AS external FROM live_dispute_inbox i
 JOIN tenants t ON i.tenant=t.tenant JOIN live_provider_secrets s USING(provider,store_id)
 WHERE i.tenant=s.tenant AND i.next_check<=clock_timestamp() AND s.revoked_at IS NULL AND NOT t.suspended
 ORDER BY i.next_check LIMIT 6`;
export function inbox(
  db: DB,
  tenant: string,
  tx: MerchantSession,
): Pick<Store, "claim" | "signals" | "observe" | "verify"> {
  const verify: Store["verify"] = async (reading, provider, store) => {
    const p = await tx.records(provider).byId(reading.paymentId);
    return (
      !!p &&
      p.status === "confirmed" &&
      p.storeId === store &&
      p.amount === reading.total &&
      p.currency === reading.currency &&
      p.requestId === reading.session &&
      p.attempt === reading.attempt
    );
  };
  return {
    verify,
    async claim(ref, read) {
      if (tx.paused || ref.tenant !== tenant) return;
      const records = tx.records(ref.provider);
      const account = await records.binding();
      if (!account || account.revoked || account.store.id !== ref.store) return;
      const row = (
        await db.query(
          `UPDATE live_dispute_inbox SET lease=gen_random_uuid(),attempts=attempts+1,
    next_check=clock_timestamp()+LEAST(3600,60*(1<<least(attempts,6)))*interval '1 second'
    WHERE ${where} AND next_check<=clock_timestamp() RETURNING lease,amount,currency,original_id AS original`,
          args(ref),
        )
      ).rows[0];
      if (!row) return;
      return {
        ...ref,
        ...row,
        keys: read ? await records.resolve(account) : undefined,
      };
    },
    async signals(c) {
      const q = await db.query<{ event: string }>(
        `SELECT DISTINCT event FROM live_dispute_receipts WHERE ${where}`,
        args(c),
      );
      return q.rows.map((r) => r.event);
    },
    async observe(c, projection, reading) {
      if (tx.paused) return;
      const previous = (
        await db.query(
          `SELECT conflict FROM live_dispute_inbox WHERE ${where} AND lease=$5 FOR UPDATE`,
          [...args(c), c.lease],
        )
      ).rows[0];
      if (!previous) return;
      const account = await tx.records(c.provider).binding();
      if (!account || account.revoked || account.store.id !== c.store) return;
      let paymentId;
      if (reading) {
        if (!(await verify(reading, c.provider, c.store))) return;
        paymentId = reading.paymentId;
      } else {
        // Only the signed authorization can identify the underlying Pay by Link collection.
        const matches = await db.query<{ id: string }>(
          `SELECT DISTINCT p.id FROM live_refund_evidence e JOIN live_collections p
    ON (p.tenant,p.provider,p.store_id,p.id::text)=(e.tenant,e.provider,e.store_id,e.reference)
    WHERE e.tenant=$1 AND e.provider=$2 AND e.store_id=$3 AND e.original_id=$4 AND e.event='authorized'
    AND e.amount=p.amount AND p.amount>=$5 AND e.currency=$6 AND p.currency=e.currency AND p.status='confirmed' LIMIT 2`,
          [tenant, c.provider, c.store, c.original, c.amount, c.currency],
        );
        if (matches.rows.length !== 1) return;
        paymentId = matches.rows[0].id;
      }
      const old = (
        await db.query<Docket>(
          select +
            " AND d.provider=$3 AND d.store_id=$4 AND d.external_id=$5 FOR UPDATE OF d",
          [tenant, false, c.provider, c.store, c.external],
        )
      ).rows[0];
      if (old && old.paymentId !== paymentId) return;
      const fresh: Projection = previous.conflict
        ? { ...projection, status: "review" }
        : projection;
      const { status, reason, funds, dueAt } = old ? merge(old, fresh) : fresh;
      const inserted = await db.query(
        `INSERT INTO live_disputes AS d(tenant,provider,store_id,external_id,payment_id,amount,currency,status,reason,funds,due_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
    ON CONFLICT(tenant,provider,store_id,external_id) DO UPDATE SET revision=d.revision+1,updated_at=clock_timestamp(),
    status=$8,reason=$9,funds=$10,due_at=$11
    WHERE (d.status,d.reason,d.funds,d.due_at) IS DISTINCT FROM (EXCLUDED.status,EXCLUDED.reason,EXCLUDED.funds,EXCLUDED.due_at)
    RETURNING id`,
        [
          ...args(c),
          paymentId,
          c.amount,
          c.currency,
          status,
          reason,
          funds,
          dueAt,
        ],
      );
      if (inserted.rowCount)
        await record(
          db,
          tenant,
          inserted.rows[0].id,
          reading ? "lookup" : "webhook",
        );
      const follow =
        !!reading &&
        (actionable(status) ||
          status === "under_review" ||
          status === "review");
      await db.query(
        `UPDATE live_dispute_inbox SET lease=NULL,attempts=0,next_check=CASE WHEN $5 THEN clock_timestamp()+interval '1 hour' END
    WHERE ${where}`,
        [...args(c), follow],
      );
    },
  };
}
