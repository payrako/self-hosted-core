import type { DB } from "../../../platform/postgres";
import { assert } from "../../../shared-kernel/rules";
import type { Docket } from "../domain/live";
import { eventView } from "../domain/live";
export const select = `SELECT d.id,d.provider,d.store_id AS store,d.external_id AS external,i.original_id AS original,
 d.payment_id AS "paymentId",c.order_id AS "orderId",d.amount,d.currency,d.reason,d.due_at AS "dueAt",d.status,d.funds,
 d.decision,d.response,d.revision,d.created_at AS "createdAt",d.updated_at AS "updatedAt",i.conflict
 FROM live_disputes d JOIN live_dispute_inbox i USING(tenant,provider,store_id,external_id)
 JOIN live_collections c ON (c.tenant,c.provider,c.id)=(d.tenant,d.provider,d.payment_id)
 WHERE d.tenant=$1 AND (NOT $2::boolean OR c.api_key_id IS NOT NULL)`;
export async function find(
  db: DB,
  tenant: string,
  machine: boolean,
  id: string,
) {
  const r = await db.query<Docket>(select + " AND d.id=$3 FOR UPDATE OF d", [
    tenant,
    machine,
    id,
  ]);
  assert(r.rows[0], "not_found");
  return r.rows[0];
}
export async function record(
  db: DB,
  tenant: string,
  id: string,
  source: string,
  actor: string | null = null,
) {
  const r = await find(db, tenant, false, id);
  const snapshot = eventView(r);
  await db.query(
    `INSERT INTO live_dispute_history(tenant,dispute_id,revision,source,snapshot) VALUES($1,$2,$3,$4,$5)`,
    [tenant, id, r.revision, source, { ...snapshot, decision: r.decision }],
  );
  await db.query(
    "INSERT INTO credential_events(tenant,actor,action,subject) VALUES($1,$2,$3,$4)",
    [tenant, actor, "live.dispute." + source, r.provider + "/" + id],
  );
  await db.query(
    `INSERT INTO live_deliveries(tenant,provider,collection_id,dispute_id,revision,destination_version,event)
 SELECT $1,$2,$3,$4,$5,v.version,'dispute.updated' FROM live_destinations v
 JOIN live_dispute_settings s ON s.tenant=v.tenant AND s.destination_version=v.version
 WHERE v.tenant=$1 AND v.verified_at IS NOT NULL`,
    [tenant, r.provider, r.paymentId, r.id, r.revision],
  );
}
