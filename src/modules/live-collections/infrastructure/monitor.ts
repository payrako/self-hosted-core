import type { DB } from "../../../platform/postgres";
import type { Sealer } from "../../credentials/public-api";
import { destinationContext } from "../../webhooks/public-api";
import {
  pageSize,
  type MonitorStore,
  type Section,
} from "../application/monitor";

const join =
  " LEFT JOIN live_collections c ON c.tenant=e.tenant AND c.provider=e.provider AND c.id=e.collection_id";
const problems =
  "outcome IN ('unmatched','conflict','missing') AND reviewed_at IS NULL";
const pending = "status IN ('pending','unknown')";
const failures = "state='dead' AND event<>'webhook.test'";
const queued = "state IN ('queued','sending') AND event<>'webhook.test'";
const queries: Record<Section, { select: string; open: string }> = {
  payments: {
    select: `SELECT e.id,e.provider,e.order_id AS "orderId",e.amount,e.currency,e.status,e.reason,e.created_at AS "createdAt",
    e.check_after AS "checkAfter",e.lookup_until AS lease,e.check_failures AS failures,e.notified_at AS "notifiedAt",
    e.request_id IS NOT NULL OR e.hosted_reference IS NOT NULL AS "hasReference",s.revoked_at IS NULL AND s.store_id=e.store_id AS connected
    FROM live_collections e JOIN live_provider_secrets s USING(tenant,provider)`,
    open: pending,
  },
  receipts: {
    select:
      `SELECT e.id,e.provider,c.order_id AS "orderId",e.outcome,e.duplicates,e.created_at AS "createdAt",
    e.discrepancy,c.amount AS "expectedAmount",c.currency AS "expectedCurrency",
    e.reported_amount::float8 AS "reportedAmount",e.reported_currency AS "reportedCurrency",e.last_seen AS "lastSeen",e.reviewed_at AS "reviewedAt" FROM live_receipts e` +
      join,
    open: problems,
  },
  checks: {
    select:
      `SELECT e.id,e.provider,c.order_id AS "orderId",e.outcome,e.reason,e.source,e.created_at AS "createdAt" FROM live_checks e` +
      join,
    open: "outcome IN ('unknown','expired')",
  },
  deliveries: {
    select:
      `SELECT e.id,e.provider,c.order_id AS "orderId",e.created_at AS "createdAt",e.event,e.state,e.tries,e.replays,
    e.destination_version AS version,e.response_code AS "responseCode",e.reason,e.due_at AS "dueAt" FROM live_deliveries e` +
      join,
    open: failures,
  },
};
export function monitorStore(
  db: DB,
  tenant: string,
  actor: string,
  vault: Sealer,
  onReplace: () => Promise<void>,
): MonitorStore {
  return {
    async destination() {
      return (
        (
          await db.query(
            'SELECT version,host,verified_at AS "verifiedAt" FROM live_destinations WHERE tenant=$1',
            [tenant],
          )
        ).rows[0] ?? { version: 0, host: null, verifiedAt: null }
      );
    },
    async replace(version, value) {
      await onReplace();
      const record = value
        ? vault.seal(destinationContext(tenant, version), value)
        : null;
      await db.query(
        `INSERT INTO live_destinations(tenant,version,host,envelope) VALUES($1,$2,$3,$4)
       ON CONFLICT(tenant) DO UPDATE SET version=excluded.version,host=excluded.host,envelope=excluded.envelope,
       verified_at=NULL,changed_at=clock_timestamp()`,
        [tenant, version, value ? new URL(value.url).hostname : null, record],
      );
      await db.query(
        `UPDATE live_deliveries SET state='cancelled',due_at=NULL
       WHERE tenant=$1 AND state IN ('queued','sending','dead')`,
        [tenant],
      );
    },
    async test(version) {
      return (
        await db.query(
          "INSERT INTO live_deliveries(tenant,destination_version,event) VALUES($1,$2,'webhook.test') RETURNING id",
          [tenant, version],
        )
      ).rows[0].id;
    },
    async replay(version, id) {
      return !!(
        await db.query(
          `UPDATE live_deliveries SET state='queued',due_at=clock_timestamp(),tries=0,replays=replays+1,response_code=NULL,reason=NULL
       WHERE tenant=$1 AND destination_version=$2 AND id=$3 AND ` + failures,
          [tenant, version, id],
        )
      ).rowCount;
    },
    async review(id) {
      return !!(
        await db.query(
          "UPDATE live_receipts SET reviewed_at=clock_timestamp(),reviewed_by=$3 WHERE tenant=$1 AND id=$2 AND " +
            problems,
          [tenant, id, actor],
        )
      ).rowCount;
    },
    async history({
      section,
      page,
      open,
      provider,
      orderId,
      queued: inFlight,
    }) {
      const { select, open: condition } = queries[section];
      const alias = section === "payments" ? "e" : "c";
      const rows = await db.query(
        select +
          ` WHERE e.tenant=$1 AND ($2::text IS NULL OR e.provider=$2)
      AND ($3::text IS NULL OR ${alias}.order_id=$3)` +
          (open
            ? " AND " + condition
            : section === "deliveries" && inFlight
              ? " AND " + queued
              : "") +
          " ORDER BY e.created_at DESC,e.id DESC LIMIT $4 OFFSET $5",
        [
          tenant,
          provider ?? null,
          orderId ?? null,
          pageSize + 1,
          page * pageSize,
        ],
      );
      return {
        payments: [],
        receipts: [],
        checks: [],
        deliveries: [],
        [section]: rows.rows,
      };
    },
    async summary() {
      return (
        await db.query(
          `SELECT
     (SELECT count(*)::int FROM live_collections WHERE tenant=$1 AND ${pending}) AS pending,
     (SELECT count(*)::int FROM live_receipts WHERE tenant=$1 AND ${problems}) AS issues,
     (SELECT count(*)::int FROM live_deliveries WHERE tenant=$1 AND ${failures}) AS dead,
     (SELECT count(*)::int FROM live_deliveries WHERE tenant=$1 AND ${queued}) AS queued`,
          [tenant],
        )
      ).rows[0];
    },
  };
}
