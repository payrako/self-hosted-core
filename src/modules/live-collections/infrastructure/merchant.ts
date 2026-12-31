import { createHash, createHmac, randomUUID } from "node:crypto";
import type { DB } from "../../../platform/postgres";
import { assert } from "../../../shared-kernel/rules";
import { canonicalOrder, type PaymentView } from "../domain/merchant";
import type { RequestStore } from "../application/merchant";
import { leased } from "./routes";

export async function usedToday(db: DB, tenant: string) {
  return (
    await db.query<{ used: number }>(
      // Console subscriptions have no machine key. Count them alongside API
      // requests exactly once under the same per-merchant admission lock.
      `SELECT (
       (SELECT count(*) FROM live_api_requests WHERE tenant=$1
         AND created_at>=date_trunc('day',statement_timestamp(),'UTC')) +
       (SELECT count(*) FROM live_subscription_occurrences o
         JOIN live_subscriptions s ON s.tenant=o.tenant AND s.id=o.subscription_id
         WHERE o.tenant=$1 AND s.key_id IS NULL
           AND o.created_at>=date_trunc('day',statement_timestamp(),'UTC'))
       )::int AS used`,
      [tenant],
    )
  ).rows[0].used;
}

// The collection remains authoritative. A leased routing preflight may
// expire without ever contacting a processor to create a payment.
const projection = `SELECT a.id,a.created_at AS "createdAt",c.provider,
 COALESCE(c.order_id,r.order_id) AS reference,COALESCE(c.currency,r.currency) AS currency,
 COALESCE(c.amount,r.amount) AS amount,COALESCE(c.method,'hosted') AS "paymentMethod",
 COALESCE(c.status,CASE WHEN r.state='checking' AND ${leased} THEN 'checking' ELSE 'unavailable' END) AS status
 FROM live_api_requests a
 LEFT JOIN live_collections c ON (c.tenant,c.id,c.api_key_id)=(a.tenant,a.id,a.key_id)
 LEFT JOIN live_route_runs r ON (r.tenant,r.id,r.api_key_id)=(a.tenant,a.id,a.key_id)
 WHERE a.tenant=$1`;
export async function paymentViews(db: DB, tenant: string, ids: string[]) {
  return ids.length
    ? (
        await db.query<PaymentView>(projection + " AND a.id=ANY($2::uuid[])", [
          tenant,
          ids,
        ])
      ).rows
    : [];
}
export function requests(
  db: DB,
  tenant: string,
  keyId: string,
  limit: number,
  secret: string,
): RequestStore {
  return {
    async claim(key, order) {
      const hash = createHash("sha256").update(key).digest("hex");
      const intent = createHmac("sha256", secret)
        .update(
          "live-payment:v1:" +
            tenant +
            ":" +
            hash +
            ":" +
            canonicalOrder(order),
        )
        .digest("hex");
      const id = randomUUID();
      const inserted = await db.query(
        `INSERT INTO live_api_requests(tenant,id,key_id,request_hash,intent_mac)
     VALUES($1,$2,$3,$4,$5) ON CONFLICT(tenant,request_hash) DO NOTHING`,
        [tenant, id, keyId, hash, intent],
      );
      if (inserted.rowCount) {
        // The tenant lock serializes admissions across keys. Roll back the
        // claim with the payment if the shared UTC budget has been consumed.
        assert((await usedToday(db, tenant)) <= limit, "quota_exhausted");
        return { id, fresh: true };
      }
      const {
        rows: [old],
      } = await db.query(
        "SELECT id,intent_mac FROM live_api_requests WHERE tenant=$1 AND request_hash=$2",
        [tenant, hash],
      );
      assert(old?.intent_mac === intent, "idempotency_conflict");
      return { id: old.id, fresh: false };
    },
    async get(id) {
      const {
        rows: [row],
      } = await db.query<PaymentView>(projection + " AND a.id=$2", [
        tenant,
        id,
      ]);
      assert(row, "not_found");
      return row;
    },
    async list({ reference, limit, after }) {
      return (
        await db.query<PaymentView>(
          projection +
            `
 AND ($2::text IS NULL OR COALESCE(c.order_id,r.order_id)=$2)
 AND ($3::uuid IS NULL OR a.seq < (SELECT seq FROM live_api_requests WHERE tenant=$1 AND id=$3))
 ORDER BY a.seq DESC LIMIT $4`,
          [tenant, reference ?? null, after ?? null, limit + 1],
        )
      ).rows;
    },
  };
}
