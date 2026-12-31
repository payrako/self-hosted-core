import { createHash } from "node:crypto";
import { assert } from "../../../shared-kernel/rules";
import type { DB } from "../../../platform/postgres";
import type { ApiLimits, Sealer } from "../../credentials/public-api";
import type {
  MerchantSession,
  Records,
  Order,
} from "../../live-collections/public-api";
import type { Agreement, Terms } from "../domain/live";
import { snapshot, final } from "../domain/live";
import type { Session } from "../application/live-ports";
type Context = {
  billing: Session["billing"];
  tenant: string;
  keyId?: string;
  actor: string | null;
  available: boolean;
  isManager(person: string): Promise<boolean>;
  vault: Sealer;
  limits: ApiLimits;
  records: (s: Agreement) => Records;
  claim: (key: string | null, order: Order) => Promise<string>;
};
const hash = (x: string) => createHash("sha256").update(x).digest("hex");
const intent = (s: Terms) =>
  hash(
    JSON.stringify([
      s.reference,
      s.provider,
      s.method,
      s.amount,
      s.currency,
      s.cadence,
      s.cycles ?? null,
    ]),
  );
const columns = `tenant,id,actor,key_id AS "keyId",store_id AS store,reference,provider,method,amount,currency,cadence,cycles,status,revision,paid,anchor,next_due AS "nextDue",payment_id AS "paymentId",reason,expires_at AS "expiresAt",created_at AS "createdAt",updated_at AS "updatedAt"`;
const read = `SELECT ${columns} FROM live_subscriptions WHERE tenant=$1 AND (NOT $2::boolean OR key_id IS NOT NULL)`;
export const mandateContext = (
  s: Pick<Agreement, "tenant" | "provider" | "store" | "id">,
) => ({
  tenant: s.tenant,
  provider: "subscription:" + s.provider + ":" + s.store + ":" + s.id,
  version: 1,
});
export const due = `SELECT s.id,s.tenant FROM live_subscriptions s JOIN tenants t USING(tenant)
 WHERE s.wake_at<=clock_timestamp() AND NOT t.suspended ORDER BY s.wake_at,s.id LIMIT 12`;

export function subscriptionStore(
  db: DB,
  tx: MerchantSession,
  ctx: Context,
): Session {
  const { tenant, keyId, actor } = ctx,
    scope = [tenant, !!keyId];
  const find = async (id: string) => {
    const r = await db.query<Agreement>(read + " AND id=$3 FOR UPDATE", [
      ...scope,
      id,
    ]);
    assert(r.rows[0], "not_found");
    return r.rows[0];
  };
  async function audit(action: string, target: string) {
    await db.query(
      "INSERT INTO credential_events(tenant,actor,action,subject) VALUES($1,$2,$3,$4)",
      [tenant, actor, "live.subscription." + action, target],
    );
  }
  async function record(s: Agreement, source: string) {
    await db.query(
      "INSERT INTO live_subscription_history(tenant,subscription_id,revision,source,snapshot) VALUES($1,$2,$3,$4,$5)",
      [tenant, s.id, s.revision, source, snapshot(s)],
    );
    await audit(source, s.provider + "/" + s.id);
    await db.query(
      `INSERT INTO live_deliveries(tenant,provider,collection_id,subscription_id,revision,destination_version,event)
 SELECT $1,$2,$3,$4,$5,v.version,'subscription.updated' FROM live_destinations v JOIN live_subscription_settings s ON s.tenant=v.tenant AND s.destination_version=v.version
 WHERE v.tenant=$1 AND v.verified_at IS NOT NULL`,
      [tenant, s.provider, s.paymentId, s.id, s.revision],
    );
    if (source !== "created") await ctx.billing.transition(s, source);
    return s;
  }
  return {
    tenant,
    billing: ctx.billing,
    available: ctx.available,
    limits: ctx.limits,
    now: tx.now,
    paused: tx.paused,
    records: (provider, s) => (s ? ctx.records(s) : tx.records(provider)),
    async settings() {
      return (
        await db.query(
          `SELECT coalesce(s.enabled,false) enabled,coalesce(s.version,0) version,d.version AS "destinationVersion",coalesce(s.destination_version=d.version,false) subscribed FROM (SELECT $1::text tenant) t
 LEFT JOIN live_subscription_settings s USING(tenant) LEFT JOIN live_destinations d ON d.tenant=t.tenant AND d.verified_at IS NOT NULL`,
          [tenant],
        )
      ).rows[0];
    },
    async saveSettings(p) {
      await db.query(
        `INSERT INTO live_subscription_settings(tenant,actor,version,enabled,destination_version) VALUES($1,$2,$3,$4,$5)
 ON CONFLICT(tenant) DO UPDATE SET actor=$2,version=$3,enabled=$4,destination_version=$5,updated_at=clock_timestamp()`,
        [
          tenant,
          actor,
          p.version + 1,
          p.enabled,
          p.subscribe ? p.destinationVersion : null,
        ],
      );
      await audit("settings", String(p.version + 1));
    },
    async mfa() {
      return !!(
        await db.query(
          "SELECT 1 FROM people WHERE id=$1 AND factor IS NOT NULL FOR SHARE",
          [actor],
        )
      ).rowCount;
    },
    auditLink: (s) => audit("link", s.provider + "/" + s.id),
    async name() {
      return (
        await db.query("SELECT name FROM merchant_profiles WHERE tenant=$1", [
          tenant,
        ])
      ).rows[0].name;
    },
    async existing(input, key) {
      const row = (
        await db.query(
          "SELECT id,intent_hash,key_id,actor FROM live_subscriptions WHERE tenant=$1 AND request_hash=$2",
          [tenant, hash(key)],
        )
      ).rows[0];
      if (!row) return;
      assert(
        row.intent_hash === intent(input) &&
          row.key_id === (keyId ?? null) &&
          row.actor === actor,
        "idempotency_conflict",
      );
      return find(row.id);
    },
    async create(input, key, store, billed) {
      const { reference, provider, method, amount, currency, cadence, cycles } =
        input;
      const r = await db.query<Agreement>(
        `INSERT INTO live_subscriptions(tenant,actor,key_id,request_hash,intent_hash,reference,provider,store_id,method,amount,currency,cadence,cycles,status,expires_at,wake_at)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'pending',now()+$14::int*interval '1 day',now()+$14::int*interval '1 day') ON CONFLICT DO NOTHING RETURNING ${columns}`,
        [
          tenant,
          actor,
          keyId ?? null,
          hash(key),
          intent(input),
          reference,
          provider,
          store,
          method,
          amount,
          currency,
          cadence,
          cycles ?? null,
          billed ? 31 : 1,
        ],
      );
      assert(r.rowCount, "idempotency_conflict");
      return record(r.rows[0], "created");
    },
    lookup: find,
    async list(q) {
      return (
        await db.query<Agreement>(
          read +
            ` AND ($3::text IS NULL OR status=$3) AND ($4::text IS NULL OR reference=$4)
 AND ($5::uuid IS NULL OR (created_at,id)<(SELECT created_at,id FROM live_subscriptions WHERE tenant=$1 AND id=$5))
 ORDER BY created_at DESC,id DESC LIMIT $6`,
          [
            ...scope,
            q.status ?? null,
            q.reference ?? null,
            q.after ?? null,
            q.limit + 1,
          ],
        )
      ).rows;
    },
    async history(id) {
      return (
        await db.query(
          `SELECT revision,source,snapshot->>'status' status,happened_at at_time FROM live_subscription_history WHERE tenant=$1 AND subscription_id=$2 ORDER BY revision DESC LIMIT 100`,
          [tenant, id],
        )
      ).rows.map(({ at_time, ...h }) => ({ ...h, at: at_time.toISOString() }));
    },
    async payments(id) {
      return (
        await db.query(
          `SELECT p.id,o.kind,p.status,o.due_at,o.approved_at FROM live_subscription_occurrences o JOIN live_collections p ON (p.tenant,p.provider,p.id)=(o.tenant,o.provider,o.payment_id) WHERE o.tenant=$1 AND o.subscription_id=$2 ORDER BY o.revision DESC LIMIT 100`,
          [tenant, id],
        )
      ).rows.map(({ due_at, approved_at, ...r }) => ({
        ...r,
        dueAt: due_at.toISOString(),
        approvedAt: approved_at?.toISOString() ?? null,
      }));
    },
    async save(s, source, wake, mandate) {
      const clear = final(s) || mandate === null;
      const sealed =
        !clear && mandate ? ctx.vault.seal(mandateContext(s), mandate) : null;
      const r = await db.query<Agreement>(
        `UPDATE live_subscriptions SET status=$4,paid=$5,anchor=$6,next_due=$7,payment_id=$8,reason=$9,wake_at=$10,
 amount=$13,expires_at=$14,mandate=CASE WHEN $11 THEN NULL ELSE COALESCE($12::jsonb,mandate) END,updated_at=clock_timestamp(),revision=revision+1
 WHERE tenant=$1 AND id=$2 AND revision=$3 RETURNING ${columns}`,
        [
          tenant,
          s.id,
          s.revision,
          s.status,
          s.paid,
          s.anchor,
          s.nextDue,
          s.paymentId,
          s.reason,
          wake,
          clear,
          sealed,
          s.amount,
          s.expiresAt,
        ],
      );
      assert(r.rowCount, "stale_version");
      return record(r.rows[0], source);
    },
    async wake(s, at) {
      await db.query(
        "UPDATE live_subscriptions SET wake_at=$3 WHERE tenant=$1 AND id=$2",
        [tenant, s.id, at],
      );
    },
    async seen(id, key, c) {
      const fingerprint = hash(JSON.stringify([id, c.action, c.revision]));
      const args = [tenant, hash(key)];
      const r = await db.query(
        "INSERT INTO live_subscription_commands(tenant,key_hash,intent_hash,subscription_id) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING",
        [...args, fingerprint, id],
      );
      if (r.rowCount) return false;
      assert(
        (
          await db.query(
            "SELECT 1 FROM live_subscription_commands WHERE tenant=$1 AND key_hash=$2 AND intent_hash=$3",
            [...args, fingerprint],
          )
        ).rowCount,
        "idempotency_conflict",
      );
      return true;
    },
    async issuer(s) {
      if (s.keyId)
        return !!(
          await db.query(
            `SELECT 1 FROM live_api_keys WHERE tenant=$1 AND id=$2 AND revoked_at IS NULL AND expires_at>clock_timestamp()
 AND (retire_at IS NULL OR retire_at>clock_timestamp()) AND 'subscriptions'=ANY(scopes) AND ('billing'=ANY(scopes) OR NOT EXISTS(SELECT 1 FROM billing_accounts WHERE tenant=$1 AND subscription_id=$3)) FOR SHARE`,
            [tenant, s.keyId, s.id],
          )
        ).rowCount;
      return !!s.actor && ctx.isManager(s.actor);
    },
    claim: (s, order) => ctx.claim(s.keyId, order),
    async occurrence(s, id, kind) {
      await db.query(
        `INSERT INTO live_subscription_occurrences(tenant,subscription_id,provider,payment_id,revision,due_at,kind,approved_at,terms_version)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          tenant,
          s.id,
          s.provider,
          id,
          s.revision,
          s.nextDue ?? tx.now,
          kind,
          kind === "renewal" ? null : tx.now,
          kind === "renewal" ? null : 1,
        ],
      );
    },
    async mandate(s) {
      const r = (
        await db.query(
          "SELECT mandate FROM live_subscriptions WHERE tenant=$1 AND id=$2",
          [tenant, s.id],
        )
      ).rows[0];
      if (!r.mandate) return;
      const { method, customer } = ctx.vault.open(mandateContext(s), r.mandate);
      assert(method && customer, "subscription_unavailable");
      return { method, customer };
    },
  };
}
