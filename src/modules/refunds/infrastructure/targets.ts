import type { DB } from "../../../platform/postgres";
import { assert } from "../../../shared-kernel/rules";
import type { Target } from "../domain/live";

// Reduce evidence per payment. A settled line must come from the automatic report
// reader. Manual imports can restrict eligibility but cannot grant it.
const select = `SELECT c.id,c.provider,c.store_id AS store,c.order_id AS "orderId",c.status,c.currency,c.amount,
 s.store_id=c.store_id AND s.revoked_at IS NULL AS connected,s.webhook,
 totals.refunded,totals.reserved,totals.linked,totals.unlinked,debits.reported,
 (debits.disputed OR COALESCE(signals.blocked,false) OR auth.n>1 OR EXISTS(
  SELECT 1 FROM live_disputes d JOIN live_dispute_inbox i USING(tenant,provider,store_id,external_id)
  WHERE d.tenant=c.tenant AND d.payment_id=c.id AND (d.status<>'won' OR i.conflict OR i.next_check<=clock_timestamp() OR i.lease IS NOT NULL)
 ) OR EXISTS(
  SELECT 1 FROM live_dispute_inbox i WHERE i.tenant=c.tenant AND i.provider=c.provider AND i.store_id=c.store_id AND i.original_id=auth.original
   AND (i.conflict OR i.next_check IS NOT NULL)
 )) AS disputed,
 CASE WHEN auth.n=1 AND (signals.captured OR debits.settled) THEN auth.original END AS captured
 FROM live_collections c JOIN live_provider_secrets s USING(tenant,provider)
 CROSS JOIN LATERAL (
 SELECT
 coalesce(bool_or(credit_note_id IS NOT NULL) FILTER(WHERE status IN ('accepted','succeeded')),false) linked,
 coalesce(bool_or(credit_note_id IS NULL) FILTER(WHERE status IN ('accepted','succeeded')),false) unlinked,
 coalesce(sum(amount) FILTER(WHERE status IN ('accepted','succeeded')),0)::int refunded,
 coalesce(sum(amount) FILTER(WHERE status IN ('pending','unknown')),0)::int reserved
 FROM live_refunds r WHERE r.tenant=c.tenant AND r.payment_id=c.id
 ) totals
 CROSS JOIN LATERAL (
 SELECT count(DISTINCT e.original_id) n,min(e.original_id) original FROM live_refund_evidence e
 WHERE e.tenant=c.tenant AND e.provider=c.provider AND e.store_id=c.store_id AND e.reference=c.id::text
 AND e.event='authorized' AND e.amount=c.amount AND e.currency=c.currency
 ) auth
 CROSS JOIN LATERAL (
 SELECT bool_or(e.event='captured' AND e.currency=c.currency AND e.amount=c.amount) captured,
 bool_or(e.event='blocked' OR
 (e.event IN ('accepted','failed','reversed') AND NOT EXISTS(
 SELECT 1 FROM live_refunds r WHERE r.tenant=c.tenant AND r.payment_id=c.id AND r.original_id=e.original_id
 AND r.provider_id=e.external_id AND r.amount=e.amount AND r.currency=e.currency))) blocked
 FROM live_refund_evidence e WHERE e.tenant=c.tenant AND e.provider=c.provider AND e.store_id=c.store_id AND e.original_id=auth.original
 ) signals
 CROSS JOIN LATERAL (
 SELECT coalesce(sum(-i.gross) FILTER(WHERE i.kind='refund'),0)::float8 reported,
 coalesce(bool_or(i.kind='chargeback' OR p.source_changed OR p.store_id<>c.store_id OR p.currency<>c.currency),false) disputed,
 bool_or(i.kind='payment' AND i.gross=c.amount AND p.provider='adyen' AND i.payment_ref=c.id::text
 AND EXISTS(SELECT 1 FROM statement_runs sr JOIN settlement_imports si ON (si.tenant,si.id)=(sr.tenant,sr.import_id)
 WHERE sr.tenant=c.tenant AND sr.import_id=p.import_id AND si.source='adyen')) settled
 FROM settlement_items i JOIN settlement_payouts p ON (p.tenant,p.id)=(i.tenant,i.payout_id)
 WHERE i.tenant=c.tenant AND i.collection_id=c.id AND NOT i.retired AND NOT p.retired AND i.kind IN ('payment','chargeback','refund')
 ) debits
 WHERE c.tenant=$1 AND (NOT $2::boolean OR c.api_key_id IS NOT NULL)`;
// Shared, read-only projection. $1 is the tenant, $2 limits API callers to machine payments.
export const capturedCollections = `SELECT proof.id FROM (${select}) proof WHERE proof.captured IS NOT NULL`;
export function targets(db: DB, tenant: string, machine: boolean) {
  return {
    async target(id: string) {
      const row = (
        await db.query<Target>(select + " AND c.id=$3 FOR UPDATE OF c", [
          tenant,
          machine,
          id,
        ])
      ).rows[0];
      assert(row, "not_found");
      return row;
    },
    async targets(search: string, after?: string) {
      return (
        await db.query<Target>(
          select +
            ` AND c.status='confirmed' AND ($3='' OR position(lower($3) in lower(c.order_id))>0 OR c.id::text=$3)
    AND ($4::uuid IS NULL OR (c.created_at,c.id)<(SELECT created_at,id FROM live_collections WHERE tenant=$1 AND id=$4))
    ORDER BY c.created_at DESC,c.id DESC LIMIT 16`,
          [tenant, machine, search, after ?? null],
        )
      ).rows;
    },
  };
}
