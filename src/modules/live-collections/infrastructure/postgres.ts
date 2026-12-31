import { syncRecords } from "./sync";
import type { SyncRecords } from "../application/sync-ports";
import { ensureFree } from "./routes";
import { createHash } from "node:crypto";
import type { DB } from "../../../platform/postgres";
import { assert } from "../../../shared-kernel/rules";
import type { Envelope, Sealer } from "../../credentials/public-api";
import type { Scope, Collection } from "../domain/collection";
import type { Records } from "../application/ports";

const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const select = `SELECT EXISTS(SELECT 1 FROM live_subscription_occurrences o WHERE o.tenant=live_collections.tenant AND o.payment_id=live_collections.id AND o.kind='renewal') AS renewal, tenant,provider,id,attempt,store_id AS "storeId",version,order_id AS "orderId",amount,currency,hosted_reference AS "hostedReference",method,reference,status,
 check_failures AS "checkFailures", request_id AS "requestId",created_at AS "createdAt",check_after AS "checkAfter",reason,
 CASE WHEN created_at>now()-interval '30 minutes' THEN next_action END AS sealed
 FROM live_collections WHERE tenant=$1 AND provider=$2`;

export function ledger(
  db: DB,
  vault: Sealer,
  { tenant, provider }: Scope,
  actor: string | null,
  apiKeyId?: string,
): SyncRecords &
  Pick<
    Records,
    "outstanding" | "history" | "byId" | "add" | "update" | "audit"
  > {
  const args = [tenant, provider];
  const context = (item: Collection) => ({
    tenant,
    provider: "action:" + provider + ":" + item.id,
    version: item.version,
  });
  const referenceContext = (row: Pick<Collection, "id" | "version">) => ({
    tenant,
    provider: "request:" + provider + ":" + row.id,
    version: row.version,
  });
  function decode({
    hostedReference,
    sealed,
    ...item
  }: Collection & {
    sealed: Envelope | null;
    hostedReference: Envelope | null;
  }): Collection {
    if (hostedReference) {
      const { externalId } = vault.open(
        referenceContext(item),
        hostedReference,
      );
      if (item.requestId) {
        assert(digest(externalId) === item.requestId, "inconsistent_outcome");
        item.requestId = externalId;
      } else item.lookupHint = externalId;
    }
    if (!sealed) return item;
    const { url } = vault.open(context(item), sealed);
    return {
      ...item,
      nextAction: url
        ? { type: "redirect", paymentMethod: item.method, url }
        : { type: "ussd", paymentMethod: item.method },
    };
  }
  return {
    ...syncRecords(db, vault, { tenant, provider }),
    async outstanding() {
      return Boolean(
        (
          await db.query(
            "SELECT 1 FROM live_collections WHERE tenant=$1 AND provider=$2 AND status IN ('pending','unknown') LIMIT 1",
            args,
          )
        ).rowCount,
      );
    },
    async history() {
      const rows = await db.query(
        select +
          ` AND (status IN ('pending','unknown') OR id IN (SELECT id FROM live_collections WHERE tenant=$1 AND provider=$2 ORDER BY created_at DESC LIMIT 25)) ORDER BY created_at DESC`,
        args,
      );
      return rows.rows.map(decode);
    },
    async byId(id) {
      const row = (
        await db.query(select + " AND id=$3 FOR UPDATE", [...args, id])
      ).rows[0];
      return row && decode(row);
    },
    async add(item) {
      await ensureFree(db, tenant, item.orderId, item.id);
      const result = await db.query(
        `INSERT INTO live_collections(tenant,provider,id,attempt,actor,order_id,version,store_id,amount,currency,method,reference,status,reason,api_key_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'unknown','dispatch',$13) ON CONFLICT(tenant,order_id) DO NOTHING`,
        [
          ...args,
          item.id,
          item.attempt,
          actor,
          item.orderId,
          item.version,
          item.storeId,
          item.amount,
          item.currency,
          item.method,
          item.reference,
          apiKeyId ?? null,
        ],
      );
      assert(result.rowCount, "live_duplicate");
    },
    async update(item) {
      const action = item.nextAction;
      const externalId = item.method === "hosted" ? item.requestId : null;
      const hostedReference = externalId
        ? vault.seal(referenceContext(item), { externalId })
        : null;
      const sealed = action
        ? vault.seal(context(item), {
            url: action.type === "redirect" ? action.url : "",
          })
        : null;
      await db.query(
        `UPDATE live_collections SET status=$4,reason=$5,request_id=$6,check_after=CASE WHEN wake_pending AND $4 IN ('pending','unknown') THEN clock_timestamp() ELSE $7::timestamptz END,updated_at=now(),
   hosted_reference=COALESCE($9::jsonb,hosted_reference),
   next_action=CASE WHEN EXISTS(SELECT 1 FROM live_provider_secrets WHERE tenant=$1 AND provider=$2 AND revoked_at IS NULL) THEN $8::jsonb END
   WHERE tenant=$1 AND provider=$2 AND id=$3`,
        [
          ...args,
          item.id,
          item.status,
          item.reason,
          externalId ? digest(externalId) : item.requestId,
          item.checkAfter,
          sealed,
          hostedReference,
        ],
      );
    },
    async audit(action, id) {
      const name = "live." + action;
      await db.query(
        "INSERT INTO credential_events(tenant,actor,action,subject) VALUES ($1,$2,$3,$4)",
        [tenant, actor, name, provider + (id ? "/" + id : "")],
      );
      if (actor)
        await db.query(
          `INSERT INTO access_history(person,organization,action,subject)
     SELECT $1,organization,$3,$2 FROM merchant_profiles WHERE tenant=$2`,
          [actor, tenant, "credential." + name],
        );
    },
  };
}
export async function clearActions(db: DB, { tenant, provider }: Scope) {
  await db.query(
    "UPDATE live_collections SET next_action=NULL WHERE tenant=$1 AND provider=$2 AND next_action IS NOT NULL",
    [tenant, provider],
  );
}
export const dueQuery = `SELECT c.tenant,c.provider,c.id FROM live_collections c JOIN tenants t USING(tenant)
 JOIN live_provider_secrets s USING(tenant,provider)
 WHERE c.provider=$1 AND c.status IN ('pending','unknown') AND (c.request_id IS NOT NULL OR c.hosted_reference IS NOT NULL) AND c.check_after<=now() AND (c.lookup_until IS NULL OR c.lookup_until<=now())
 AND (c.created_at>now()-interval '24 hours' OR c.notified_at>now()-interval '1 hour') AND NOT t.suspended AND s.revoked_at IS NULL AND c.store_id=s.store_id
 ORDER BY c.check_after LIMIT 8`;
