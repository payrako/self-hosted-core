import type { DB } from "../../../platform/postgres";
import type { ReturnRead } from "../application/returns";
import type { Subject } from "../domain/returns";
import { reviewPayouts } from "./read";

export function returnRead(
  db: DB,
  tenant: string,
  machine: boolean,
  lines: ReturnRead["lines"],
): ReturnRead {
  return {
    lines,
    payouts: (ids) => reviewPayouts(db, tenant, ids),
    async subjects(q) {
      const rows = await db.query<Subject>(
        `SELECT a.id,to_json(a.created_at) AS "createdAt",a.provider,a.amount,a.currency,a.payment_id AS "paymentId",a.order_id AS "orderId",
     CASE WHEN a.status IS NOT NULL THEN json_build_object('id',a.id,'status',a.status,'reference',a.reference) END AS refund,
     CASE WHEN a.note_id IS NOT NULL THEN json_build_object('id',a.note_id,'number',a.note_number,'kind',a.note_kind,'invoiceId',a.invoice_id,'invoiceNumber',a.invoice_number) END AS "creditNote"
     FROM settlement_return_subjects a
     WHERE a.tenant=$1 AND (NOT $2 OR a.machine)
      AND (a.status IS NOT NULL OR NOT EXISTS (
       SELECT 1 FROM live_refunds r WHERE r.tenant=a.tenant AND r.credit_note_id=a.id))
      AND ($3::uuid IS NULL OR a.payment_id=$3)
      AND ($4::uuid IS NULL OR (a.status IS NOT NULL AND a.id=$4))
      AND ($5::uuid IS NULL OR a.note_id=$5)
      AND ($6::uuid IS NULL OR a.invoice_id=$6)
      AND ($7::text IS NULL OR a.provider=$7)
      AND ($8::text IS NULL OR a.currency=$8)
      AND ($9::date IS NULL OR (a.created_at>=$9::date::timestamp AT TIME ZONE 'UTC'
       AND a.created_at<($9::date+interval '1 month') AT TIME ZONE 'UTC'))
      AND ($10::text IS NULL OR $10 IN (a.id::text,a.reference,a.note_id::text,a.invoice_id::text,a.payment_id::text,a.order_id,a.note_number,a.invoice_number))
      AND ($11::uuid IS NULL OR (a.created_at,a.id)<(
        SELECT c.created_at,c.id FROM settlement_return_subjects c WHERE c.tenant=$1 AND c.id=$11 AND (NOT $2 OR c.machine)))
     ORDER BY a.created_at DESC,a.id DESC LIMIT $12 OFFSET $13`,
        [
          tenant,
          machine,
          q.paymentId,
          q.refundId,
          q.creditNoteId,
          q.invoiceId,
          q.provider,
          q.currency,
          q.month ? q.month + "-01" : null,
          q.search,
          q.after,
          q.limit + 1,
          q.offset ?? 0,
        ],
      );
      return rows.rows;
    },
    async matches(ids) {
      return (
        await db.query<{
          refundId: string;
          count: number;
          payoutId: string | null;
        }>(
          `
     SELECT refund_id AS "refundId",count(*)::int AS count,
       CASE WHEN count(*)=1 THEN min(payout_id::text) END AS "payoutId"
     FROM settlement_refund_links WHERE tenant=$1 AND refund_id=ANY($2::uuid[]) GROUP BY refund_id`,
          [tenant, ids],
        )
      ).rows;
    },
  };
}
