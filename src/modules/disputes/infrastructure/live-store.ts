import { createHash, createHmac } from "node:crypto";
import type { DB } from "../../../platform/postgres";
import { assert } from "../../../shared-kernel/rules";
import type { MerchantSession } from "../../live-collections/public-api";
import type { Docket } from "../domain/live";
import type { Store, Reply } from "../application/live-ports";
import { select, find, record } from "./revisions";
import { inbox } from "./inbox";
const keyHash = (key: string) => createHash("sha256").update(key).digest("hex");
const fingerprint = (key: string, id: string, c: Reply) =>
  createHmac("sha256", key)
    .update(
      JSON.stringify([
        id,
        c.action,
        c.revision,
        c.reasonCode,
        c.message,
        c.documents,
      ]),
    )
    .digest("hex");
type Identity = {
  tenant: string;
  available: boolean;
  actor: string | null;
  keyId?: string;
};
export function disputeStore(
  db: DB,
  tx: MerchantSession,
  { tenant, available, actor, keyId }: Identity,
): Store {
  const machine = !!keyId;
  const get = (id: string) => find(db, tenant, machine, id);
  return {
    ...inbox(db, tenant, tx),
    available,
    paused: tx.paused,
    now: tx.now,
    get,
    async settings() {
      return (
        await db.query(
          `SELECT coalesce(s.enabled,false) enabled,coalesce(s.version,0) version,d.version AS "destinationVersion",
   coalesce(s.destination_version=d.version,false) subscribed FROM (SELECT $1::text tenant) t
   LEFT JOIN live_dispute_settings s USING(tenant) LEFT JOIN live_destinations d ON d.tenant=t.tenant AND d.verified_at IS NOT NULL`,
          [tenant],
        )
      ).rows[0];
    },
    async configure(s) {
      await db.query(
        `INSERT INTO live_dispute_settings(tenant,actor,enabled,version,destination_version) VALUES($1,$2,$3,$4,$5)
   ON CONFLICT(tenant) DO UPDATE SET actor=$2,enabled=$3,version=$4,destination_version=$5,updated_at=clock_timestamp()`,
        [
          tenant,
          actor,
          s.enabled,
          s.version + 1,
          s.subscribe ? s.destinationVersion : null,
        ],
      );
      await db.query(
        "INSERT INTO credential_events(tenant,actor,action,subject) VALUES($1,$2,'live.dispute.settings',$3)",
        [tenant, actor, String(s.version + 1)],
      );
    },
    async mfa() {
      return !!(
        await db.query(
          "SELECT 1 FROM people WHERE id=$1 AND factor IS NOT NULL FOR SHARE",
          [actor],
        )
      ).rowCount;
    },
    async overview() {
      return (
        await db.query(
          `SELECT count(*) FILTER(WHERE response IN ('none','failed') AND status IN ('inquiry','needs_response'))::int AS open,
    count(*) FILTER(WHERE response IN ('none','failed') AND status IN ('inquiry','needs_response') AND due_at<=clock_timestamp()+interval '48 hours')::int urgent,
    count(*) FILTER(WHERE status IN ('under_review','reversed','review') OR (response='unknown' AND status IN ('inquiry','needs_response')))::int checking,
    (SELECT count(*)::int FROM live_dispute_inbox i WHERE i.tenant=$1 AND NOT EXISTS(SELECT 1 FROM live_disputes d
      WHERE (i.tenant,i.provider,i.store_id,i.external_id)=(d.tenant,d.provider,d.store_id,d.external_id))) unmatched
    FROM live_disputes WHERE tenant=$1`,
          [tenant],
        )
      ).rows[0];
    },
    async list(q) {
      return (
        await db.query<Docket>(
          select +
            `
    AND ($3::uuid IS NULL OR d.payment_id=$3)
    AND ($4::text IS NULL OR d.status=$4)
    AND ($5::text IS NULL OR d.provider=$5)
    AND ($6='' OR position(lower($6) IN lower(c.order_id))>0 OR d.id::text=$6 OR d.payment_id::text=$6)
    AND ($7::uuid IS NULL OR (d.created_at,d.id)<(SELECT created_at,id FROM live_disputes WHERE tenant=$1 AND id=$7))
    ORDER BY d.created_at DESC,d.id DESC LIMIT $8`,
          [
            tenant,
            machine,
            q.paymentId ?? null,
            q.status ?? null,
            q.provider ?? null,
            q.query ?? "",
            q.after ?? null,
            q.limit + 1,
          ],
        )
      ).rows;
    },
    async history(id) {
      return (
        await db.query(
          `SELECT revision,source,snapshot->>'status' status,snapshot->>'response' response,
   snapshot->>'decision' decision,snapshot->>'funds' funds,happened_at AS at FROM live_dispute_history
   WHERE tenant=$1 AND dispute_id=$2 ORDER BY revision DESC LIMIT 100`,
          [tenant, id],
        )
      ).rows.map((h) => ({ ...h, at: h.at.toISOString() }));
    },
    async account(r) {
      const store = tx.records(r.provider),
        binding = await store.binding();
      assert(
        binding &&
          !binding.revoked &&
          binding.webhook &&
          binding.store.id === r.store,
        "dispute_disconnected",
      );
      const busy = await db.query(
        `SELECT 1 FROM live_dispute_inbox WHERE tenant=$1 AND provider=$2 AND store_id=$3 AND external_id=$4
    AND (conflict OR lease IS NOT NULL OR next_check<=clock_timestamp())`,
        [tenant, r.provider, r.store, r.external],
      );
      assert(!busy.rowCount, "dispute_unverified");
      return { keys: await store.resolve(binding), version: binding.version };
    },
    async prior(id, key, cmd) {
      const r = await db.query(
        "SELECT fingerprint FROM live_dispute_actions WHERE tenant=$1 AND key_hash=$2",
        [tenant, keyHash(key)],
      );
      if (!r.rowCount) return false;
      assert(
        r.rows[0].fingerprint === fingerprint(key, id, cmd),
        "idempotency_conflict",
      );
      await get(id);
      return true;
    },
    async reserve(r, key, cmd) {
      const row = await db.query(
        `INSERT INTO live_dispute_actions(tenant,dispute_id,revision,key_hash,fingerprint,actor,api_key_id,decision,document_count,state)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'unknown') ON CONFLICT DO NOTHING RETURNING id`,
        [
          tenant,
          r.id,
          r.revision,
          keyHash(key),
          fingerprint(key, r.id, cmd),
          actor,
          keyId ?? null,
          cmd.action,
          cmd.documents?.length ?? 0,
        ],
      );
      assert(row.rowCount, "idempotency_conflict");
      await db.query(
        `UPDATE live_disputes SET decision=$3,response='unknown',revision=revision+1,updated_at=clock_timestamp()
    WHERE tenant=$1 AND id=$2`,
        [tenant, r.id, cmd.action],
      );
      await record(db, tenant, r.id, cmd.action, actor);
      return { tenant, id: row.rows[0].id };
    },
    async finish(id, attempt, answer) {
      const r = await get(id);
      if (answer.outcome === "unknown") return;
      const a = await db.query(
        `UPDATE live_dispute_actions SET state=$4 WHERE tenant=$1 AND id=$2 AND dispute_id=$3 AND state='unknown' RETURNING revision`,
        [tenant, attempt, id, answer.outcome],
      );
      if (!a.rowCount) return;
      // New PSP evidence wins if it arrived while the merchant command was in flight.
      const status =
        r.revision === a.rows[0].revision + 1
          ? (answer.status ?? r.status)
          : r.status;
      await db.query(
        `UPDATE live_disputes SET status=$3,response=$4,revision=revision+1,updated_at=clock_timestamp()
    WHERE tenant=$1 AND id=$2`,
        [tenant, id, status, answer.outcome],
      );
      await record(db, tenant, id, answer.outcome);
    },
  };
}
