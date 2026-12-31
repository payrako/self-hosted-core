import type { DB } from "../../../platform/postgres";
import { assert } from "../../../shared-kernel/rules";
import type { RouteStore } from "../application/route-ports";

// All writes run under the same short merchant lock as manual collections.
// A crashed preflight cannot resume once its lease expires.
export const leased =
  "r.created_at > clock_timestamp() - interval '60 seconds'";

export async function ensureFree(
  db: DB,
  tenant: string,
  orderId: string,
  ticket?: string,
) {
  const busy = await db.query(
    `SELECT 1 FROM live_route_runs r WHERE r.tenant=$1 AND r.order_id=$2 AND r.state='checking'
      AND r.id IS DISTINCT FROM $3 AND ${leased} UNION ALL SELECT 1 FROM checkout_sessions WHERE tenant=$1 AND reference=$2 AND submitted_at IS NULL AND cancelled_at IS NULL AND expires_at>clock_timestamp()`,
    [tenant, orderId, ticket ?? null],
  );
  assert(!busy.rowCount, "live_duplicate");
}

export function routeStore(
  db: DB,
  tenant: string,
  actor: string | null,
  apiKeyId?: string,
): RouteStore {
  return {
    async revisions(limit) {
      return (
        await db.query(
          `SELECT version,policy,created_at AS "createdAt"
        FROM live_routing_policies WHERE tenant=$1 ORDER BY version DESC LIMIT $2`,
          [tenant, limit],
        )
      ).rows;
    },
    async publish(version, policy) {
      await db.query(
        "INSERT INTO live_routing_policies(tenant,version,actor,policy) VALUES($1,$2,$3,$4)",
        [tenant, version, actor, policy],
      );
    },
    async samples(provider, version) {
      return (
        await db.query(
          `SELECT p.code,p.latency_ms AS "latencyMs",p.created_at AS at,
        COALESCE((c.status='unknown' AND c.reason IS DISTINCT FROM 'dispatch') OR c.status='rejected',false) AS uncertain
        FROM live_route_probes p LEFT JOIN live_collections c
          ON c.tenant=p.tenant AND c.id=p.run_id AND c.provider=p.provider
        WHERE p.tenant=$1 AND p.provider=$2 AND p.version=$3 AND p.created_at>now()-interval '24 hours'
        ORDER BY p.created_at DESC LIMIT 20`,
          [tenant, provider, version],
        )
      ).rows;
    },
    async recent() {
      return (
        await db.query(
          `SELECT r.id,r.version,r.decision,r.provider,r.created_at AS "createdAt",c.status,
        json_build_object('orderId',r.order_id,'amount',r.amount,'currency',r.currency) AS "order",
        CASE WHEN r.state='checking' AND NOT (${leased}) THEN 'stopped' ELSE r.state END AS state,
        COALESCE((SELECT json_agg(json_build_object('provider',p.provider,'version',p.version,
         'code',p.code,'latencyMs',p.latency_ms) ORDER BY p.created_at)
         FROM live_route_probes p WHERE p.tenant=r.tenant AND p.run_id=r.id),'[]') AS probes
        FROM live_route_runs r LEFT JOIN live_collections c USING(tenant,provider,id)
        WHERE r.tenant=$1 ORDER BY r.created_at DESC LIMIT 25`,
          [tenant],
        )
      ).rows;
    },
    async available(orderId) {
      await ensureFree(db, tenant, orderId);
      const duplicate = await db.query(
        "SELECT 1 FROM live_collections WHERE tenant=$1 AND order_id=$2",
        [tenant, orderId],
      );
      assert(!duplicate.rowCount, "live_duplicate");
    },
    async exists(id) {
      return Boolean(
        (
          await db.query(
            "SELECT 1 FROM live_route_runs WHERE tenant=$1 AND id=$2 AND actor=$3",
            [tenant, id, actor],
          )
        ).rowCount,
      );
    },
    async start({ id, version, order, decision }) {
      await this.available(order.orderId);
      await db.query(
        `UPDATE live_route_runs r SET state='stopped' WHERE tenant=$1 AND order_id=$2 AND state='checking' AND NOT (${leased})`,
        [tenant, order.orderId],
      );
      await db.query(
        `INSERT INTO live_route_runs(tenant,id,actor,version,order_id,amount,currency,decision,state,api_key_id)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,'checking',$9)`,
        [
          tenant,
          id,
          actor,
          version,
          order.orderId,
          order.amount,
          order.currency,
          decision,
          apiKeyId ?? null,
        ],
      );
    },
    async checking(id) {
      const active = await db.query(
        `SELECT 1 FROM live_route_runs r WHERE tenant=$1 AND id=$2 AND actor IS NOT DISTINCT FROM $3::uuid AND api_key_id IS NOT DISTINCT FROM $4::uuid AND state='checking' AND ${leased} FOR UPDATE`,
        [tenant, id, actor, apiKeyId ?? null],
      );
      assert(active.rowCount, "stale_operation");
    },
    async record(id, p) {
      await db.query(
        `INSERT INTO live_route_probes(tenant,run_id,provider,version,code,latency_ms)
        VALUES($1,$2,$3,$4,$5,$6)`,
        [tenant, id, p.provider, p.version, p.code, p.latencyMs],
      );
    },
    async close(id, state, provider) {
      const result = await db.query(
        `UPDATE live_route_runs SET state=$3,provider=$4 WHERE tenant=$1 AND id=$2 AND state='checking'`,
        [tenant, id, state, provider ?? null],
      );
      if (state !== "stopped") assert(result.rowCount, "stale_operation");
    },
  };
}
