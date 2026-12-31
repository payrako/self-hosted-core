import { createHash } from "node:crypto";
import { transaction, type DB } from "../../../platform/postgres";
import { assert } from "../../../shared-kernel/rules";
import type { Sealer } from "../../credentials/public-api";
import type { Receive } from "../application/receipts";
import { assess, hookPath, type Observation } from "../domain/delivery";
import { noticeContext } from "../public-api";
import { authenticate } from "./authenticate";

function digest(input: string) {
  return createHash("sha256").update(input).digest("hex");
}
export function messageKey(provider: string, reference: string) {
  // Brevo's email API and its callbacks can differ in angle bracket wrapping.
  return digest(
    provider +
      "|" +
      (provider === "brevo" ? reference.replace(/^<(.+)>$/, "$1") : reference),
  );
}
export function publicOrigin(value: string) {
  if (!value) return "";
  const u = new URL(value);
  assert(
    u.protocol === "https:" &&
      !u.username &&
      !u.password &&
      !u.port &&
      u.hostname.includes(".") &&
      (value === u.origin || value === u.origin + "/"),
    "invalid_live_config",
  );
  return u.origin;
}

// Both arrival orders take the channel lock before updating the job and timeline.
export async function reconcileReports(
  db: DB,
  tenant: string,
  channel: string,
  epoch: number,
  key: string,
  jobId: string,
) {
  const linked = await db.query(
    `UPDATE notice_reports SET job_id=$5 WHERE tenant=$1 AND channel_id=$2 AND tracking_epoch=$3
      AND message_key=$4 AND job_id IS NULL AND received_at>now()-interval '10 minutes'`,
    [tenant, channel, epoch, key, jobId],
  );
  if (!linked.rowCount) return;
  const { rows } = await db.query<{ status: Observation }>(
    "SELECT status FROM notice_reports WHERE tenant=$1 AND job_id=$2",
    [tenant, jobId],
  );
  const result = assess(rows.map((r) => r.status));
  await db.query(
    `UPDATE notice_jobs SET delivery=$3,reported_at=clock_timestamp(),acknowledged=false
      WHERE tenant=$1 AND id=$2 AND delivery IS DISTINCT FROM $3`,
    [tenant, jobId, result],
  );
  await db.query(
    "UPDATE notice_channels SET last_report_at=clock_timestamp() WHERE tenant=$1 AND id=$2",
    [tenant, channel],
  );
}
export async function stopTracking(db: DB, tenant: string, channel: string) {
  await db.query(
    `UPDATE notice_jobs SET delivery='stopped', message_key=NULL
   WHERE tenant=$1 AND channel_id=$2 AND delivery IN ('waiting','sent','delayed')`,
    [tenant, channel],
  );
  await db.query(
    "DELETE FROM notice_reports WHERE tenant=$1 AND channel_id=$2 AND job_id IS NULL",
    [tenant, channel],
  );
}
export function receiveReports(vault: Sealer, origin: string): Receive {
  return async (input) =>
    transaction(async (db) => {
      const { provider, channel } = input;
      const {
        rows: [c],
      } = await db.query(
        `SELECT tenant,medium,envelope,key_version,tracking_epoch FROM notice_channels
       WHERE id=$1 AND provider=$2 AND tracking_epoch IS NOT NULL FOR UPDATE`,
        [channel, provider],
      );
      assert(c, "invalid_signature");
      const { tenant, tracking_epoch: epoch } = c;
      const material = vault.open(
        noticeContext(tenant, channel, provider, c.key_version),
        c.envelope,
      );
      assert(material.hookSecret, "invalid_signature");
      const report = authenticate(input, {
        medium: c.medium,
        secret: material.hookSecret,
        account: material.account,
        callback: origin + hookPath(provider, channel),
      });
      if (!report) return;
      const key = messageKey(provider, report.reference);
      const args = [tenant, channel, epoch, key];
      const { rows: jobs } = await db.query(
        `SELECT id FROM notice_jobs WHERE tenant=$1 AND channel_id=$2 AND tracking_epoch=$3 AND message_key=$4
         AND state='accepted' LIMIT 2 FOR UPDATE`,
        args,
      );
      if (jobs.length > 1) return;
      if (!jobs.length) {
        // Some providers fan out every event to every subscription. Buffer only during a live send.
        const inflight = await db.query(
          `SELECT 1 FROM notice_jobs WHERE tenant=$1 AND channel_id=$2 AND tracking_epoch=$3
         AND state='sending' AND due_at>clock_timestamp()
         AND (SELECT count(*) FROM notice_reports WHERE tenant=$1 AND channel_id=$2 AND job_id IS NULL AND received_at>now()-interval '10 minutes')<32 LIMIT 1`,
          [tenant, channel, epoch],
        );
        if (!inflight.rowCount) return;
      }
      // An obsolete, unlinked observation must not mask a later valid retry.
      await db.query(
        `DELETE FROM notice_reports WHERE tenant=$1 AND channel_id=$2 AND tracking_epoch=$3
        AND job_id IS NULL AND received_at<=now()-interval '10 minutes'`,
        [tenant, channel, epoch],
      );
      const event = digest(report.event ?? key + "|" + report.status);
      const stored = await db.query(
        `INSERT INTO notice_reports(tenant,channel_id,tracking_epoch,message_key,event_key,status)
       VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
        [...args, event, report.status],
      );
      if (stored.rowCount && jobs[0])
        await reconcileReports(db, tenant, channel, epoch, key, jobs[0].id);
    });
}
