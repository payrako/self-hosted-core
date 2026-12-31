import type { DB } from "../../../platform/postgres";
import type { Query } from "../domain/channel";
import { hookPath } from "../domain/delivery";
const open = "j.delivery IN ('waiting','sent','delayed')";
const late = "(" + open + " AND j.accepted_at <= now()-interval '24 hours')";
const waiting = "(" + open + " AND NOT " + late + ")";
const undelivered =
  "(j.delivery IN ('failed','bounced','blocked','complained','conflict') OR " +
  late +
  ")";
const reviewable = "(j.state IN ('failed','uncertain') OR " + undelivered + ")";
export const issues = reviewable + " AND NOT j.acknowledged";
export const activeWindow = "submitted_at>now()-interval '24 hours'";
export const retryable = `j.state='failed' AND j.replays<3 AND j.purpose<>'verification' AND NOT j.acknowledged
 AND c.state='active' AND c.version=j.version AND j.created_at>now()-interval '23 hours'`;
export async function view(
  db: DB,
  tenant: string,
  paused: boolean,
  q: Query,
  origin: string,
) {
  const count = (
    await db.query(
      "SELECT count(*)::int AS n FROM notice_jobs j WHERE j.tenant=$1 AND " +
        issues,
      [tenant],
    )
  ).rows[0].n;
  if (q.action === "summary") return { kind: "summary", issues: count };
  const { rows: channels } = await db.query(
    `SELECT id,version,medium,provider,state,locale,priority,topics,daily_limit AS "dailyLimit",
 tracking_version AS "trackingVersion",tracking_epoch IS NOT NULL AS tracking,to_json(last_report_at) AS "lastReportAt",
 recipient_hint AS recipient,sender_hint AS sender,attempts,to_json(expires_at) AS "expiresAt",to_json(verified_at) AS "verifiedAt",
 (SELECT count(*)::int FROM notice_channel_usage j WHERE j.tenant=c.tenant AND j.channel_id=c.id AND ${activeWindow}) AS used
 FROM notice_channels c WHERE tenant=$1 AND state<>'removed' ORDER BY medium,id`,
    [tenant],
  );
  const filters = {
    email: "j.medium='email'",
    sms: "j.medium='sms'",
    issues,
    waiting,
    undelivered,
    delivered: "j.delivery='delivered'",
    all: "true",
  };
  const {
    rows: [counts],
  } = await db.query(
    `SELECT count(*) FILTER (WHERE j.delivery='delivered')::int AS delivered,
     count(*) FILTER (WHERE ${waiting})::int AS waiting, count(*) FILTER (WHERE ${undelivered})::int AS undelivered
   FROM notice_jobs j WHERE j.tenant=$1 AND j.delivery IS NOT NULL AND j.accepted_at>now()-interval '90 days'`,
    [tenant],
  );
  const size = 20;
  const { rows } = await db.query(
    `SELECT j.id,j.channel_id AS "channelId",j.medium,j.provider,j.purpose,j.state,j.tries,j.replays,j.acknowledged,j.failure,
 CASE WHEN j.key_version=c.key_version THEN c.recipient_hint END AS recipient,
 to_json(j.created_at) AS "createdAt",to_json(j.due_at) AS "dueAt",e.case_id AS "caseId",e.action AS event,e.severity,
 to_json(j.accepted_at) AS "acceptedAt",to_json(j.reported_at) AS "reportedAt",
 CASE WHEN ${late} THEN 'unconfirmed' ELSE j.delivery END AS delivery,
 coalesce((SELECT json_agg(json_build_object('status',r.status,'at',r.received_at) ORDER BY r.received_at,r.status)
 FROM notice_reports r WHERE r.tenant=j.tenant AND r.job_id=j.id),'[]') AS timeline,
 (${retryable}) AS retryable, coalesce(${reviewable},false) AS reviewable
 FROM notice_jobs j JOIN notice_channels c ON c.tenant=j.tenant AND c.id=j.channel_id
 LEFT JOIN reconciliation_events e ON e.tenant=j.tenant AND e.id=j.event_id
 WHERE j.tenant=$1 AND ${filters[q.filter]} ORDER BY j.created_at DESC,j.id LIMIT 21 OFFSET $2`,
    [tenant, size * q.page],
  );
  return {
    kind: "snapshot",
    issues: count,
    counts,
    paused,
    channels: channels.map((c) => ({
      ...c,
      callback: origin + hookPath(c.provider, c.id),
    })),
    jobs: rows.slice(0, size),
    more: rows.length > size,
  };
}
