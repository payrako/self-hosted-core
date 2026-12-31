import type { DB } from "../../../platform/postgres";
import type {
  ProductionDay,
  OperationFilter,
  ReportOperation,
} from "../application/production";

export async function productionOverview(db: DB, tenant: string) {
  const {
    rows: [{ today }],
  } = await db.query<{ today: string }>(
    "SELECT (now() AT TIME ZONE 'UTC')::date::text AS today",
  );
  const connected = await db.query<{ provider: string }>(
    "SELECT provider FROM live_provider_secrets WHERE tenant=$1 AND revoked_at IS NULL AND checked_at IS NOT NULL ORDER BY provider",
    [tenant],
  );
  const days = await db.query<ProductionDay>(
    `
    SELECT (created_at AT TIME ZONE 'UTC')::date::text AS date,provider,currency,
      (COUNT(*) FILTER (WHERE status='confirmed' AND provider<>'adyen'))::int AS confirmed,
      (COUNT(*) FILTER (WHERE status='pending'))::int AS pending,
      (COUNT(*) FILTER (WHERE status='unknown'))::int AS unknown,
      (COUNT(*) FILTER (WHERE status IN ('declined','rejected')))::int AS failed,
      COALESCE(SUM(amount) FILTER (WHERE status='confirmed' AND provider<>'adyen'),0)::text AS gross
    FROM live_collections WHERE tenant=$1 AND created_at >= (($2::date - 179)::timestamp AT TIME ZONE 'UTC')
      AND created_at <= now()
    GROUP BY 1,2,3 ORDER BY 1,2,3`,
    [tenant, today],
  );
  return {
    environment: "production" as const,
    today,
    connected: connected.rows.map((x) => x.provider),
    days: days.rows,
  };
}

// Use database timestamps at full precision for cursor comparisons. Both branches
// apply the tenant boundary before joining or looking up an earlier page.
export async function productionOperations(
  db: DB,
  tenant: string,
  filter: OperationFilter,
) {
  const { rows } = await db.query<ReportOperation>(
    `
   WITH ledger AS NOT MATERIALIZED (
    SELECT p.id,p.provider,p.created_at,p.updated_at,p.order_id,p.amount,p.currency,p.method,
      NULL::uuid AS parent,
      CASE WHEN s.payment_id IS NULL THEN 'payment' ELSE 'recurring' END AS kind,
      CASE WHEN p.status='confirmed' THEN
        CASE WHEN p.provider='adyen' THEN 'authorized' ELSE 'succeeded' END
        ELSE p.status END AS state
    FROM live_collections p LEFT JOIN live_subscription_occurrences s
      ON s.tenant=p.tenant AND s.provider=p.provider AND s.payment_id=p.id
    WHERE p.tenant=$1
    UNION ALL
    SELECT r.id,r.provider,r.created_at,r.updated_at,p.order_id,r.amount,r.currency,p.method,
      r.payment_id,'refund',r.status
    FROM live_refunds r JOIN live_collections p
      ON p.tenant=r.tenant AND p.provider=r.provider AND p.id=r.payment_id
    WHERE r.tenant=$1
   )
   SELECT id,kind,provider,created_at AS "createdAt",updated_at AS "updatedAt",
     order_id AS "orderId",amount,currency,method,parent,state FROM ledger
   WHERE ($2::uuid IS NULL OR (created_at,id) < (SELECT created_at,id FROM ledger WHERE id=$2))
     AND ($3::uuid IS NULL OR id=$3)
     AND ($4::int IS NULL OR created_at >= now()-make_interval(days=>$4))
     AND ($5::text IS NULL OR starts_with(id::text,lower($5)) OR starts_with(lower(order_id),lower($5)))
     AND ($6::text IS NULL OR currency=$6)
     AND ($7::text IS NULL OR provider=$7)
     AND ($8::text IS NULL OR state=$8)
     AND ($9::text IS NULL OR kind=$9)
   ORDER BY created_at DESC,id DESC LIMIT $10`,
    [
      tenant,
      filter.before,
      filter.id,
      filter.days,
      filter.search,
      filter.currency,
      filter.provider,
      filter.state,
      filter.kind,
      filter.limit + 1,
    ],
  );
  const items = rows.slice(0, filter.limit);
  return { items, next: rows.length > filter.limit ? items.at(-1)!.id : null };
}
