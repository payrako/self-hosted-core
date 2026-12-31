import type { Sealer } from "../../credentials/public-api";
import { destinationContext, type LiveQueue } from "../../webhooks/public-api";
import { transaction, type DB } from "../../../platform/postgres";

// Replacing a destination invalidates consent even if the new hostname matches.
export async function disconnectAlerts(db: DB, tenant: string) {
  await db.query(
    "UPDATE reconciliation_watch SET alerts='off',destination_version=NULL,version=version+1 WHERE tenant=$1 AND alerts<>'off'",
    [tenant],
  );
  await db.query(
    "UPDATE reconciliation_events SET delivery='cancelled',due_at=NULL WHERE tenant=$1 AND delivery IN ('queued','sending','dead')",
    [tenant],
  );
}

export function alertQueue(vault: Sealer): LiveQueue {
  return {
    async claim(only) {
      if (only) return;
      return transaction(async (db) => {
        const {
          rows: [row],
        } =
          await db.query(`SELECT e.id,e.tenant,e.case_id,e.version,e.action,e.state,e.severity,e.created_at,e.issues,e.tries,e.replays,c.kind,
      d.envelope,d.version AS target
      FROM reconciliation_events e JOIN reconciliation_cases c ON c.tenant=e.tenant AND c.id=e.case_id
      JOIN live_destinations d ON d.tenant=e.tenant AND d.version=e.destination_version
      JOIN reconciliation_watch w ON w.tenant=e.tenant AND w.destination_version=d.version
      JOIN tenants t ON t.tenant=e.tenant
      JOIN merchant_profiles m ON m.tenant=e.tenant JOIN organizations o ON o.id=m.organization
      WHERE e.delivery IN ('queued','sending') AND e.due_at<=clock_timestamp()
       AND d.verified_at IS NOT NULL AND d.envelope IS NOT NULL AND NOT t.suspended AND NOT o.archived
      ORDER BY e.due_at,e.id LIMIT 1 FOR UPDATE OF e SKIP LOCKED`);
        if (!row) return;
        const { tenant, id, target: version, replays, tries } = row;
        let key;
        if (tries < 6) {
          try {
            key = vault.open(destinationContext(tenant, version), row.envelope);
          } catch {
            /* No key material in the error log. */
          }
        }
        if (!key) {
          await db.query(
            "UPDATE reconciliation_events SET delivery='dead',failure=$3,due_at=NULL WHERE tenant=$1 AND id=$2",
            [tenant, id, tries >= 6 ? "network" : "unavailable"],
          );
          return;
        }
        await db.query(
          "UPDATE reconciliation_events SET delivery='sending',tries=tries+1,due_at=clock_timestamp()+interval '30 seconds' WHERE tenant=$1 AND id=$2",
          [tenant, id],
        );
        return {
          tenant,
          id,
          version,
          replays,
          tries: tries + 1,
          url: key.url,
          secret: key.secret,
          message: {
            environment: "live",
            id,
            tenant,
            timestamp: row.created_at.toISOString(),
            type: "reconciliation." + row.action,
            data: {
              id: row.case_id,
              kind: row.kind,
              version: row.version,
              state: row.state,
              severity: row.severity,
              issues: row.issues,
            },
          },
        };
      });
    },
    finish(job, result, state, delay) {
      return transaction(
        async (db) =>
          !!(
            await db.query(
              `UPDATE reconciliation_events SET delivery=$6,response_code=$7,failure=$8,
     due_at=CASE WHEN $6='queued' THEN clock_timestamp()+$9::integer*interval '1 second' END
     WHERE tenant=$1 AND id=$2 AND destination_version=$3 AND tries=$4 AND replays=$5 AND delivery='sending'`,
              [
                job.tenant,
                job.id,
                job.version,
                job.tries,
                job.replays,
                state,
                result.code,
                result.reason,
                delay,
              ],
            )
          ).rowCount,
      );
    },
  };
}
