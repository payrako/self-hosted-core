import { createHash } from "node:crypto";
import type { DB } from "../../../platform/postgres";
import { assert } from "../../../shared-kernel/rules";
import type { MerchantSession } from "../../live-collections/public-api";
import type { Store } from "../application/ports";
import type { Refund, Settings } from "../domain/live";
import { fields, record, change } from "./history";
import { targets } from "./targets";
const hash = (key: string) => createHash("sha256").update(key).digest("hex");
type Owner = {
  tenant: string;
  actor: string | null;
  keyId?: string;
  available: boolean;
  daily: number;
};
export function refundStore(
  db: DB,
  tx: MerchantSession,
  { tenant, actor, keyId, available, daily }: Owner,
): Store {
  const machine = !!keyId;
  const scope = `FROM live_refunds r WHERE tenant=$1 AND (NOT $2::boolean OR EXISTS(
 SELECT 1 FROM live_api_requests a WHERE a.tenant=r.tenant AND a.id=r.payment_id))`;
  async function get(id: string) {
    const row = (
      await db.query<Refund>(`SELECT ${fields} ${scope} AND id=$3`, [
        tenant,
        machine,
        id,
      ])
    ).rows[0];
    assert(row, "not_found");
    return row;
  }
  return {
    ...targets(db, tenant, machine),
    get,
    tenant,
    paused: tx.paused,
    available,
    machine,
    async mfa() {
      return !!(
        await db.query(
          "SELECT 1 FROM people WHERE id=$1 AND factor IS NOT NULL FOR SHARE",
          [actor],
        )
      ).rowCount;
    },
    async settings() {
      return (
        await db.query<Settings>(
          `SELECT coalesce(s.enabled,false) enabled,coalesce(s.version,0) version,d.version AS "destinationVersion",
 coalesce(s.destination_version=d.version,false) subscribed
 FROM (SELECT $1::text AS tenant) t LEFT JOIN live_refund_settings s USING(tenant)
 LEFT JOIN live_destinations d ON d.tenant=t.tenant AND d.verified_at IS NOT NULL`,
          [tenant],
        )
      ).rows[0];
    },
    async save(s) {
      await db.query(
        `INSERT INTO live_refund_settings(tenant,actor,version,enabled,destination_version) VALUES($1,$2,$3,$4,$5)
 ON CONFLICT(tenant) DO UPDATE SET actor=$2,version=$3,enabled=$4,destination_version=$5,updated_at=clock_timestamp()`,
        [
          tenant,
          actor,
          s.version + 1,
          s.enabled,
          s.subscribe ? s.destinationVersion : null,
        ],
      );
      await db.query(
        "INSERT INTO credential_events(tenant,actor,action,subject) VALUES($1,$2,'live.refund.settings',$3)",
        [tenant, actor, String(s.version + 1)],
      );
    },
    async keys(t) {
      const records = tx.records(t.provider),
        binding = await records.binding();
      assert(
        binding && !binding.revoked && binding.store.id === t.store,
        "refund_disconnected",
      );
      const row = await records.byId(t.id);
      assert(row?.requestId, "refund_unconfirmed");
      return {
        keys: await records.resolve(binding),
        version: binding.version,
        session: row.requestId,
        attempt: row.attempt,
      };
    },
    async prior(key, i) {
      const row = (
        await db.query<Refund & { same: boolean }>(
          `SELECT ${fields},key_hash=$3 AS same ${scope} AND (key_hash=$3 OR reference=$4)
 ORDER BY (key_hash=$3) DESC LIMIT 1`,
          [tenant, machine, hash(key), i.reference],
        )
      ).rows[0];
      if (row) assert(row.same, "idempotency_conflict");
      return row;
    },
    async linked(ids) {
      if (!ids.length) return [];
      return (
        await db.query<Refund>(
          `SELECT ${fields} ${scope} AND credit_note_id=ANY($3::uuid[]) ORDER BY credit_note_id,credit_attempt`,
          [tenant, machine, ids],
        )
      ).rows;
    },
    async add(key, i, t, original, amount, credit) {
      const used = await db.query(
        `SELECT 1 FROM live_refunds WHERE tenant=$1 AND created_at>=date_trunc('day',clock_timestamp(),'UTC') LIMIT 1 OFFSET $2`,
        [tenant, daily - 1],
      );
      assert(!used.rowCount, "quota_exhausted");
      const row = (
        await db.query<Refund>(
          `INSERT INTO live_refunds(tenant,provider,payment_id,store_id,original_id,reference,key_hash,actor,api_key_id,requested,amount,currency,reason,credit_note_id,credit_attempt,next_check)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,CASE WHEN $2='stripe' THEN clock_timestamp()+interval '45 seconds' END)
 ON CONFLICT DO NOTHING RETURNING ${fields}`,
          [
            tenant,
            t.provider,
            t.id,
            t.store,
            original,
            i.reference,
            hash(key),
            actor,
            keyId ?? null,
            i.amount ?? null,
            amount,
            t.currency,
            i.reason,
            credit?.id ?? null,
            credit?.attempt ?? null,
          ],
        )
      ).rows[0];
      assert(row, "idempotency_conflict");
      await record(db, tenant, row, "reservation", actor);
      return row;
    },
    async list(q) {
      return (
        await db.query<Refund>(
          `SELECT ${fields} ${scope} AND ($3::uuid IS NULL OR payment_id=$3)
 AND ($4::text IS NULL OR reference=$4)
 AND ($5::uuid IS NULL OR (created_at,id)<(SELECT created_at,id FROM live_refunds x WHERE x.tenant=$1 AND id=$5))
 ORDER BY created_at DESC,id DESC LIMIT $6`,
          [
            tenant,
            machine,
            q.paymentId ?? null,
            q.reference ?? null,
            q.after ?? null,
            q.limit + 1,
          ],
        )
      ).rows;
    },
    result: (id, answer, source) => change(db, tenant, id, answer, source),
    async claim(id, manual) {
      const r = await get(id);
      if (tx.paused || r.status === "failed" || r.status === "reversed") return;
      const dbs = tx.records(r.provider),
        binding = await dbs.binding();
      if (!binding || binding.revoked || binding.store.id !== r.store) return;
      const lock = await db.query(
        `UPDATE live_refunds SET attempts=attempts+1,
 next_check=clock_timestamp()+least(3600,60*(attempts+1))*interval '1 second'
 WHERE tenant=$1 AND id=$2 AND ($3 OR next_check<=clock_timestamp())`,
        [tenant, id, manual],
      );
      if (lock.rowCount)
        return {
          account: await dbs.resolve(binding),
          order: r,
          external: r.external,
        };
      return;
    },
  };
}
export const dueRefunds = `SELECT r.id,r.tenant FROM live_refunds r
 JOIN live_provider_secrets s ON (s.tenant,s.provider,s.store_id)=(r.tenant,r.provider,r.store_id)
 JOIN tenants t ON t.tenant=r.tenant WHERE r.next_check<=clock_timestamp() AND NOT t.suspended AND s.revoked_at IS NULL
 ORDER BY r.next_check LIMIT 6`;
