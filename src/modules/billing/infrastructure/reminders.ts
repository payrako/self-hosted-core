import { transaction, pool } from "../../../platform/postgres";
import type { Sealer } from "../../credentials/public-api";
import {
  noticeContext,
  type Registry,
  type Shipment,
} from "../../notifications/public-api";
import { customerContext } from "../public-api";
import type { Customer } from "../domain/billing";

// Claim under the same channel lock as operational alerts. Never hold it during network I/O.
function claim(vault: Sealer, allowed: (tenant: string) => boolean) {
  return transaction(async (db): Promise<Shipment | null | undefined> => {
    const {
      rows: [row],
    } =
      await db.query(`SELECT r.id,r.tenant,r.channel_id AS channel,c.medium,c.provider,c.key_version,c.envelope,c.daily_limit,
 a.customer,a.subscription_id,i.number,i.seller->>'locale' locale,
 c.state='active' AND c.version=r.channel_version AND f.enabled AND f.channel_version=c.version
 AND f.profile->>'channelId'=c.id::text AND a.consent_at IS NOT NULL AND i.status IN ('open','overdue')
 AND s.status IN ('pending','due','past_due') AND (s.paid>0 OR s.expires_at>now()) AND NOT t.suspended AND NOT o.archived
 AND NOT EXISTS (SELECT 1 FROM live_collections p WHERE p.tenant=i.tenant AND p.id=i.payment_id AND p.status NOT IN ('declined','rejected'))
 AND NOT EXISTS(SELECT 1 FROM billing_reminders other WHERE other.tenant=r.tenant AND other.invoice_id=r.invoice_id AND
 (other.state IN ('sending','uncertain') OR other.submitted_at>now()-interval '23 hours' OR (other.days>r.days AND other.state='queued' AND other.due_at<=now()))) AS eligible
 FROM billing_reminders r JOIN billing_invoices i ON i.tenant=r.tenant AND i.id=r.invoice_id
 JOIN billing_accounts a ON a.tenant=i.tenant AND a.subscription_id=i.subscription_id
 JOIN live_subscriptions s ON s.tenant=i.tenant AND s.id=i.subscription_id
 JOIN notice_channels c ON c.tenant=r.tenant AND c.id=r.channel_id
 JOIN billing_profiles f ON f.tenant=r.tenant JOIN tenants t ON t.tenant=r.tenant JOIN merchant_profiles m ON m.tenant=r.tenant JOIN organizations o ON o.id=m.organization
 WHERE r.state='queued' AND r.due_at<=now()
 ORDER BY r.due_at,r.id LIMIT 1 FOR UPDATE OF c,r,i,s,f SKIP LOCKED`);
    if (!row) return;
    const { tenant, channel, id, medium, provider } = row;
    async function stop(reason?: string) {
      await db.query(
        "UPDATE billing_reminders SET state=$3,finished_at=now(),failure=$4 WHERE tenant=$1 AND id=$2",
        [tenant, id, reason ? "failed" : "cancelled", reason ?? null],
      );
      return null;
    }
    if (!row.eligible || !allowed(tenant)) return stop();
    const usage = await db.query(
      "SELECT count(*)::int AS used FROM notice_channel_usage WHERE tenant=$1 AND channel_id=$2 AND submitted_at>now()-interval '24 hours'",
      [tenant, channel],
    );
    if (usage.rows[0].used >= row.daily_limit) return stop("limit");
    let material;
    try {
      const customer: Customer = JSON.parse(
        vault.open(customerContext(tenant, row.subscription_id), row.customer)
          .data,
      );
      const recipient = medium === "email" ? customer.email : customer.phone;
      if (!recipient || !customer.notify) return stop();
      const {
        code: _code,
        hookSecret: _secret,
        ...credentials
      } = vault.open(
        noticeContext(tenant, channel, provider, row.key_version),
        row.envelope,
      );
      material = { ...credentials, recipient };
    } catch {
      return stop("unavailable");
    }
    await db.query(
      "UPDATE billing_reminders SET state='sending',submitted_at=now() WHERE tenant=$1 AND id=$2",
      [tenant, id],
    );
    const message =
      row.locale === "fr"
        ? {
            subject: "Rappel de facture",
            text:
              "Payrako - La facture " +
              row.number +
              " reste à payer. Utilisez le lien du marchand. Si vous avez déjà payé, ignorez ce rappel.",
          }
        : {
            subject: "Invoice reminder",
            text:
              "Payrako - Invoice " +
              row.number +
              " is due. Use the link from your merchant. If you’ve already paid, ignore this reminder.",
          };
    return {
      id,
      tenant,
      channel,
      medium,
      provider,
      material,
      message,
      tries: 1,
      replays: 0,
    };
  });
}
export function reminderWorker(
  vault: Sealer,
  registry: Registry,
  allowed: (tenant: string) => boolean,
) {
  return async () => {
    await pool.query(
      "UPDATE billing_reminders SET state='uncertain',failure='unknown',finished_at=now() WHERE state='sending' AND submitted_at<now()-interval '2 minutes'",
    );
    for (let n = 0; n < 10; n++) {
      const job = await claim(vault, allowed);
      if (job === undefined) return;
      if (!job) continue;
      const outcome = await registry(job.medium, job.provider)
        .send(job)
        .catch(() => "unknown" as const);
      const result = typeof outcome === "string" ? outcome : outcome.kind;
      const state =
        result === "accepted"
          ? "sent"
          : result === "unknown" || result === "provider"
            ? "uncertain"
            : "failed";
      await pool.query(
        "UPDATE billing_reminders SET state=$3,finished_at=now(),failure=$4 WHERE tenant=$1 AND id=$2 AND state='sending'",
        [job.tenant, job.id, state, state === "sent" ? null : result],
      );
    }
  };
}
