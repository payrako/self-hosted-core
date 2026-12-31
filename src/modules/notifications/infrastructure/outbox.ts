import { hookPath } from "../domain/delivery";
import { messageKey, reconcileReports } from "./receipts";
import { transaction, type DB } from "../../../platform/postgres";
import type { Sealer } from "../../credentials/public-api";
import type { Notice, Queue, Registry } from "../application/ports";
import type { Failure } from "../domain/channel";
import { content } from "../domain/message";
import { noticeContext } from "../public-api";
import { activeWindow } from "./inbox";

// Same commit as the case revision. Lock eligible routes until the subscription snapshot is durable.
export async function publish(db: DB, tenant: string, event: Notice) {
  await db.query(
    `INSERT INTO notice_jobs(tenant,channel_id,version,key_version,provider,medium,purpose,event_id)
 SELECT tenant,id,version,key_version,provider,medium,'case',$2 FROM notice_channels
 WHERE tenant=$1 AND state='active' AND $3=ANY(topics) AND (priority='all' OR $4='critical')
 ORDER BY id FOR SHARE ON CONFLICT(tenant,channel_id,event_id) DO NOTHING`,
    [tenant, event.eventId, event.topic, event.severity],
  );
}
export function queue(
  vault: Sealer,
  registry: Registry,
  origin: string,
): Queue {
  return {
    claim: () =>
      transaction(async (db) => {
        const {
          rows: [row],
        } =
          await db.query(`SELECT j.id,j.tenant,j.purpose,j.state,j.tries,j.replays,j.provider,j.medium,
 j.created_at<clock_timestamp()-interval '23 hours' AS expired, j.channel_id AS channel,j.key_version,
 j.submitted_at IS NOT NULL AS reserved,c.tracking_epoch,c.daily_limit,c.locale,c.envelope,c.expires_at<=clock_timestamp() OR c.attempts>=5 AS invalid,
 e.action,e.case_id AS "caseId",e.severity,k.kind
 FROM notice_jobs j JOIN notice_channels c ON c.tenant=j.tenant AND c.id=j.channel_id AND c.version=j.version
 JOIN tenants t ON t.tenant=j.tenant JOIN merchant_profiles m ON m.tenant=j.tenant JOIN organizations o ON o.id=m.organization
 LEFT JOIN reconciliation_events e ON e.tenant=j.tenant AND e.id=j.event_id
 LEFT JOIN reconciliation_cases k ON k.tenant=e.tenant AND k.id=e.case_id
 WHERE j.state IN ('queued','sending') AND j.due_at<=clock_timestamp() AND NOT t.suspended AND NOT o.archived
 AND ((j.purpose='verification' AND c.state='pending') OR (j.purpose<>'verification' AND c.state='active'))
 ORDER BY j.due_at,j.id LIMIT 1 FOR UPDATE OF c,j SKIP LOCKED`);
        if (!row) return;
        const { tenant, id, medium, provider, channel, tries, replays } = row;
        async function stop(reason: Failure) {
          await db.query(
            `UPDATE notice_jobs SET state=$3,failure=$4,updated_at=clock_timestamp(),due_at=NULL WHERE tenant=$1 AND id=$2`,
            [tenant, id, reason === "unknown" ? "uncertain" : "failed", reason],
          );
          return undefined;
        }
        // Never repeat an abandoned send if the provider may already have accepted it.
        if (
          row.state === "sending" &&
          (row.expired || tries >= 5 || !registry(medium, provider).safeRetry)
        )
          return stop("unknown");
        if (row.expired || (row.purpose === "verification" && row.invalid))
          return stop("expired");
        if (row.purpose === "case" && !row.reserved) {
          const usage = await db.query(
            `SELECT count(*)::int AS used FROM notice_channel_usage WHERE tenant=$1 AND channel_id=$2 AND ${activeWindow}`,
            [tenant, channel],
          );
          if (usage.rows[0].used >= row.daily_limit) return stop("limit");
        }
        let material, message;
        try {
          const {
            code,
            hookSecret: _verificationOnly,
            ...credentials
          } = vault.open(
            noticeContext(tenant, channel, provider, row.key_version),
            row.envelope,
          );
          material = credentials;
          message = content(row, code);
        } catch {
          return stop("unavailable");
        }
        await db.query(
          `UPDATE notice_jobs SET tracking_epoch=$3,state='sending',tries=tries+1,due_at=clock_timestamp()+interval '45 seconds',
 submitted_at=coalesce(submitted_at,clock_timestamp()),updated_at=clock_timestamp() WHERE tenant=$1 AND id=$2`,
          [tenant, id, row.tracking_epoch],
        );
        return {
          channel,
          callback:
            provider === "twilio" && origin && row.tracking_epoch
              ? origin + hookPath(provider, channel)
              : undefined,
          id,
          tenant,
          medium,
          provider,
          material,
          message,
          tries: tries + 1,
          replays,
        };
      }),
    async finish(job, result) {
      await transaction(async (db) => {
        const {
          rows: [c],
        } = await db.query(
          "SELECT tracking_epoch FROM notice_channels WHERE tenant=$1 AND id=$2 FOR UPDATE",
          [job.tenant, job.channel],
        );
        const key = result.reference
          ? messageKey(job.provider, result.reference)
          : null;
        const {
          rows: [updated],
        } = await db.query(
          `UPDATE notice_jobs SET state=$5,failure=$6,updated_at=clock_timestamp(),
           due_at=CASE WHEN $5='queued' THEN clock_timestamp()+$7::int*interval '1 second' END,
           accepted_at=CASE WHEN $5='accepted' THEN clock_timestamp() END,
           message_key=CASE WHEN tracking_epoch=$8 THEN $9::text END,
           delivery=CASE WHEN $5='accepted' AND tracking_epoch IS NOT NULL THEN
             CASE WHEN tracking_epoch=$8 THEN 'waiting' ELSE 'stopped' END END
           WHERE tenant=$1 AND id=$2 AND tries=$3 AND replays=$4 AND state='sending'
           RETURNING message_key`,
          [
            job.tenant,
            job.id,
            job.tries,
            job.replays,
            result.state,
            result.failure,
            result.delay ?? 0,
            c?.tracking_epoch ?? null,
            key,
          ],
        );
        if (updated?.message_key)
          await reconcileReports(
            db,
            job.tenant,
            job.channel,
            c.tracking_epoch,
            updated.message_key,
            job.id,
          );
      });
    },
  };
}
// Discard abandoned enrollment secrets and keep a bounded delivery history.
export async function cleanNotices() {
  await transaction(async (db) => {
    await db.query(
      "DELETE FROM notice_reports WHERE job_id IS NULL AND received_at<now()-interval '10 minutes'",
    );
    await db.query(`WITH stale AS (
 SELECT tenant,id FROM notice_channels WHERE state='pending' AND changed_at<now()-interval '24 hours' LIMIT 100 FOR UPDATE SKIP LOCKED
 ), cleared AS (
 UPDATE notice_channels c SET state='removed',version=version+1,recipient_hint=NULL,sender_hint=NULL,envelope=NULL,expires_at=NULL
 FROM stale s WHERE c.tenant=s.tenant AND c.id=s.id RETURNING c.tenant,c.id)
 UPDATE notice_jobs j SET state='cancelled',due_at=NULL,updated_at=now() FROM cleared x
 WHERE x.tenant=j.tenant AND x.id=j.channel_id AND j.state IN ('queued','sending')`);
    await db.query(`DELETE FROM notice_jobs WHERE (tenant,id) IN (SELECT tenant,id FROM notice_jobs
 WHERE updated_at<now()-interval '90 days' AND state NOT IN ('queued','sending') LIMIT 1000 FOR UPDATE SKIP LOCKED)`);
    await db.query(`DELETE FROM notice_channels c WHERE state='removed' AND NOT EXISTS
 (SELECT FROM notice_jobs j WHERE j.tenant=c.tenant AND j.channel_id=c.id)`);
  });
}
