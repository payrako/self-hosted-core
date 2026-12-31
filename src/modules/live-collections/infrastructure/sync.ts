import { createHash } from "node:crypto";
import type { DB } from "../../../platform/postgres";
import type { Sealer } from "../../credentials/public-api";
import type { Scope } from "../domain/collection";
import type { Verdict } from "../domain/evidence";
import type { SyncRecords } from "../application/sync-ports";

const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");
export function syncRecords(
  db: DB,
  vault: Sealer,
  { tenant, provider }: Scope,
): SyncRecords {
  const args = [tenant, provider];
  return {
    async receipt(event, item, verdict) {
      const fingerprint = digest(
        JSON.stringify([
          event.reference,
          event.amount,
          event.currency,
          event.requestId,
          event.attempt,
          event.method,
        ]),
      );
      const key = digest(event.eventId);
      const save = async (eventKey: string, result: Verdict) =>
        (
          await db.query(
            `INSERT INTO live_receipts(tenant,provider,collection_id,event_key,fingerprint,outcome,discrepancy,reported_amount,reported_currency)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
          ON CONFLICT(tenant,provider,event_key) DO UPDATE SET
           duplicates=live_receipts.duplicates+1,last_seen=clock_timestamp()
           WHERE live_receipts.fingerprint=EXCLUDED.fingerprint
          RETURNING duplicates`,
            [
              ...args,
              item?.id ?? null,
              eventKey,
              fingerprint,
              result.outcome,
              result.discrepancy ?? null,
              event.amount,
              /^[A-Z]{3}$/.test(event.currency) ? event.currency : null,
            ],
          )
        ).rows[0];
      // Keep contradictory evidence separate. It must neither consume a later
      // valid Jèko receipt nor replace an earlier authenticated lookup hint.
      if (verdict.outcome !== "conflict") {
        const row = await save(key, verdict);
        if (row) return row.duplicates ? "duplicate" : "new";
      }
      await save(key + "." + fingerprint, {
        outcome: "conflict",
        discrepancy: verdict.discrepancy ?? "event",
      });
      return "conflict";
    },
    async schedule(item, event) {
      const hint =
        !item.requestId && event.requestId
          ? vault.seal(
              {
                tenant,
                provider: "request:" + provider + ":" + item.id,
                version: item.version,
              },
              { externalId: event.requestId },
            )
          : null;
      await db.query(
        `UPDATE live_collections SET hosted_reference=COALESCE($4::jsonb,hosted_reference),
       last_notification=$5,notified_at=clock_timestamp(),wake_pending=true,check_after=clock_timestamp(),updated_at=clock_timestamp()
       WHERE tenant=$1 AND provider=$2 AND id=$3`,
        [...args, item.id, hint, digest(event.eventId)],
      );
    },
    async claim(item, manual) {
      const row = (
        await db.query(
          `UPDATE live_collections SET lookup_token=gen_random_uuid(),lookup_until=clock_timestamp()+interval '60 seconds'
       WHERE tenant=$1 AND provider=$2 AND id=$3 AND (lookup_until IS NULL OR lookup_until<=clock_timestamp())
       RETURNING lookup_token,wake_pending`,
          [...args, item.id],
        )
      ).rows[0];
      if (!row) return;
      await db.query(
        `UPDATE live_checks SET outcome='expired',finished_at=clock_timestamp()
       WHERE tenant=$1 AND provider=$2 AND collection_id=$3 AND outcome='checking'`,
        [...args, item.id],
      );
      await db.query(
        `INSERT INTO live_checks(tenant,provider,collection_id,id,source) VALUES($1,$2,$3,$4,$5)`,
        [
          ...args,
          item.id,
          row.lookup_token,
          manual ? "manual" : row.wake_pending ? "webhook" : "poll",
        ],
      );
      await db.query(
        "UPDATE live_collections SET wake_pending=false WHERE tenant=$1 AND provider=$2 AND id=$3",
        [...args, item.id],
      );
      return row.lookup_token;
    },
    async finishCheck(id, token, next) {
      const done = await db.query(
        `UPDATE live_collections SET lookup_token=NULL,lookup_until=NULL,
        check_failures=CASE WHEN $5='unknown' THEN check_failures+1 ELSE 0 END
        WHERE tenant=$1 AND provider=$2 AND id=$3 AND lookup_token=$4 AND lookup_until>clock_timestamp()`,
        [...args, id, token, next.status],
      );
      await db.query(
        `UPDATE live_checks SET outcome=$5,reason=$6,finished_at=clock_timestamp()
        WHERE tenant=$1 AND provider=$2 AND collection_id=$3 AND id=$4 AND outcome='checking'`,
        [
          ...args,
          id,
          token,
          done.rowCount ? next.status : "superseded",
          done.rowCount ? next.reason : null,
        ],
      );
      return !!done.rowCount;
    },
    async enqueue(item) {
      await db.query(
        `WITH revision AS (
          UPDATE live_collections SET revision=revision+1 WHERE tenant=$1 AND provider=$2 AND id=$3 RETURNING revision
        ) INSERT INTO live_deliveries(tenant,provider,collection_id,revision,destination_version,event)
        SELECT $1,$2,$3,revision.revision,d.version,$4 FROM revision,live_destinations d
        WHERE d.tenant=$1 AND d.verified_at IS NOT NULL`,
        [...args, item.id, "payment." + item.status],
      );
    },
  };
}
