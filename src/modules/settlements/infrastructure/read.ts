import type { Pair } from "../domain/model";
import type { DB } from "../../../platform/postgres";
import { size, type Store, type Summary } from "../application/ports";

const filter = ` p.tenant=$1 AND p.currency=$2 AND p.paid_on >= $3::date AND p.paid_on<$3::date+interval '1 month'
 AND ($4::text IS NULL OR p.provider=$4)`;
const date = (col: string) => `to_char(${col},'YYYY-MM-DD')`;
const pairs = `SELECT p.id,p.payout,p.reference,p.provider,p.store_id AS store,p.currency,${date("p.paid_on")} AS date,
 p.gross::float8,p.fees::float8,p.net::float8,p.adjustments::float8,p.declared::float8,
 p.manual_credit IS NOT NULL AS manual, p.ambiguous,
 coalesce(c.source_changed,false) OR EXISTS(SELECT 1 FROM settlement_payouts sp WHERE sp.tenant=p.tenant AND sp.id=p.id AND sp.source_changed) AS "sourceChanged",
 CASE WHEN c.id IS NOT NULL THEN json_build_object('id',c.id,'entry',c.entry_id,'reference',c.reference,'date',${date("c.booked_on")},'currency',c.currency,'amount',c.amount) END AS credit,
 CASE WHEN r.id IS NOT NULL THEN json_build_object('id',r.id,'provider',r.provider,'store',r.store_id,'currency',r.currency,'effective',${date("r.effective")},'bps',r.bps,'fixed',r.fixed) END AS rate
 FROM settlement_pairs p LEFT JOIN settlement_credits c ON c.tenant=p.tenant AND c.id=p.credit_id AND NOT c.retired
 LEFT JOIN LATERAL (SELECT * FROM settlement_tariffs t WHERE t.tenant=p.tenant AND t.provider=p.provider AND t.store_id=p.store_id
    AND t.currency=p.currency AND t.effective<=p.paid_on AND t.retired_at IS NULL ORDER BY t.effective DESC LIMIT 1) r ON true WHERE`;
const credits = `SELECT c.id,c.entry_id AS entry,c.amount::float8,c.currency,c.reference,c.source_changed AS changed,${date("c.booked_on")} AS date,p.payout,
 p.id IS NULL AND c.reference IS NOT NULL AND EXISTS(SELECT 1 FROM settlement_payouts x WHERE x.tenant=c.tenant AND NOT x.retired AND x.reference=c.reference AND x.manual_credit IS NULL) AS ambiguous
 FROM settlement_credits c LEFT JOIN settlement_pairs p ON p.tenant=c.tenant AND p.credit_id=c.id WHERE c.tenant=$1 AND NOT c.retired`;
export async function reviewPayouts(db: DB, tenant: string, ids: string[]) {
  return (
    await db.query<Pair>(pairs + " p.tenant=$1 AND p.id=ANY($2::uuid[])", [
      tenant,
      ids,
    ])
  ).rows;
}
export function projection(
  db: DB,
  tenant: string,
): Pick<Store, "accounts" | "payout" | "candidates" | "credit" | "summary"> {
  return {
    async accounts() {
      return (
        await db.query(
          `SELECT provider,store_id AS store FROM live_provider_secrets WHERE tenant=$1
     UNION SELECT provider,store_id FROM live_collections WHERE tenant=$1 ORDER BY 1,2`,
          [tenant],
        )
      ).rows;
    },
    async payout(id) {
      return (await db.query(pairs + " p.tenant=$1 AND p.id=$2", [tenant, id]))
        .rows[0];
    },
    async credit(id) {
      return (await db.query(credits + " AND c.id=$2", [tenant, id])).rows[0];
    },
    async candidates(p, entry) {
      return (
        await db.query(
          credits +
            ` AND NOT c.source_changed AND (p.id IS NULL OR p.id=$2) AND c.currency=$3 AND c.amount=$4 AND ($5::text IS NULL OR c.entry_id=$5)
      ORDER BY abs(c.booked_on-$6::date),c.id LIMIT 25`,
          [tenant, p.id, p.currency, p.declared, entry ?? null, p.date],
        )
      ).rows;
    },
    async summary(q) {
      const period = [tenant, q.currency, q.month + "-01", q.provider ?? null];
      const args = [tenant, q.month + "-01", q.currency, q.search ?? null];
      const page = [size + 1, q.page * size];
      const totals = (
        await db.query(
          `SELECT count(*)::int AS count,count(c.id)::int AS paired,
     coalesce(sum(p.gross),0)::float8 AS gross,coalesce(sum(p.fees),0)::float8 AS fees,
     coalesce(sum(p.adjustments),0)::float8 AS adjustments,coalesce(sum(p.net),0)::float8 AS net,
     coalesce(sum(p.declared),0)::float8 AS declared,coalesce(sum(c.amount),0)::float8 AS received
     FROM settlement_pairs p LEFT JOIN settlement_credits c ON c.tenant=p.tenant AND c.id=p.credit_id AND c.currency=p.currency AND NOT c.retired AND NOT c.source_changed
     WHERE ` + filter,
          period,
        )
      ).rows[0];
      const view: Summary = {
        totals,
        payouts: [],
        credits: [],
        payments: [],
        rates: [],
        imports: [],
        audit: [],
      };
      switch (q.section) {
        case "payouts":
          view.payouts = (
            await db.query(
              pairs +
                filter +
                ` AND ($5::text IS NULL OR p.payout=$5 OR p.reference=$5 OR c.entry_id=$5 OR EXISTS(
        SELECT 1 FROM settlement_items i LEFT JOIN live_collections l ON i.tenant=l.tenant AND i.provider=l.provider AND i.collection_id=l.id
        WHERE i.tenant=p.tenant AND i.payout_id=p.id AND (i.item=$5 OR i.payment_ref=$5 OR l.order_id=$5)))
        ORDER BY p.paid_on DESC,p.id LIMIT $6 OFFSET $7`,
              [...period, q.search ?? null, ...page],
            )
          ).rows;
          break;
        case "bank":
          view.credits = (
            await db.query(
              credits +
                ` AND c.booked_on>=$2::date AND c.booked_on<$2::date+interval '1 month' AND c.currency=$3
        AND ($4::text IS NULL OR c.entry_id=$4 OR c.reference=$4) ORDER BY c.booked_on DESC,c.id LIMIT $5 OFFSET $6`,
              [...args, ...page],
            )
          ).rows;
          break;
        case "payments":
          view.payments = (
            await db.query(
              `SELECT c.id,c.order_id AS "orderId",c.provider,c.store_id AS store,c.currency,c.amount,c.status,to_json(c.created_at) AS created
        FROM live_collections c WHERE c.tenant=$1 AND c.status='confirmed' AND c.currency=$3 AND ($4::text IS NULL OR c.order_id=$4 OR c.id::text=$4)
         AND c.created_at>=($2::date::timestamp AT TIME ZONE 'UTC') AND c.created_at<(($2::date+interval '1 month') AT TIME ZONE 'UTC')
         AND NOT EXISTS (SELECT 1 FROM settlement_items i WHERE i.tenant=c.tenant AND i.collection_id=c.id AND i.kind='payment' AND NOT i.retired)
        ORDER BY c.created_at DESC,c.id LIMIT $5 OFFSET $6`,
              [...args, ...page],
            )
          ).rows;
          break;
        case "rates":
          view.rates = (
            await db.query(
              `SELECT id,provider,store_id AS store,currency,bps,fixed::float8,${date("effective")} AS effective
        FROM settlement_tariffs WHERE tenant=$1 AND retired_at IS NULL ORDER BY effective DESC,id LIMIT $2 OFFSET $3`,
              [tenant, ...page],
            )
          ).rows;
          break;
        case "imports":
          view.imports = (
            await db.query(
              `SELECT id,source,provider,row_count AS count,to_json(created_at) AS created,to_json(retired_at) AS retired
        FROM settlement_imports WHERE tenant=$1 ORDER BY created_at DESC,id DESC LIMIT $2 OFFSET $3`,
              [tenant, ...page],
            )
          ).rows;
          break;
        case "audit":
          view.audit = (
            await db.query(
              `SELECT id,actor,action,target,reason,related,to_json(created_at) AS created FROM settlement_events
        WHERE tenant=$1 ORDER BY created_at DESC,id DESC LIMIT $2 OFFSET $3`,
              [tenant, ...page],
            )
          ).rows;
      }
      return view;
    },
  };
}
