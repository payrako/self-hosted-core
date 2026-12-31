import type { Sealer } from "../../credentials/public-api";
import { transaction } from "../../../platform/postgres";
import type { LiveQueue } from "../application/live";

import { destinationContext } from "../application/live";
export function liveQueue(vault: Sealer): LiveQueue {
  return {
    claim(only) {
      return transaction(async (db) => {
        const row = (
          await db.query(
            `SELECT e.id,e.tenant,e.event,e.created_at,e.revision,e.replays,e.destination_version AS version,
       e.tries,d.envelope,e.subscription_id,sh.snapshot AS subscription,e.dispute_id,(dh.snapshot-'decision') AS dispute,e.refund_id,r.credit_note_id,r.reference,r.amount AS refund_amount,h.status AS refund_status,c.id AS payment,c.order_id,c.amount,c.currency,c.provider,c.method
       FROM live_deliveries e JOIN live_destinations d ON d.tenant=e.tenant AND d.version=e.destination_version
       JOIN tenants t ON t.tenant=e.tenant
       LEFT JOIN live_collections c ON c.tenant=e.tenant AND c.provider=e.provider AND c.id=e.collection_id
       LEFT JOIN live_subscription_history sh ON sh.tenant=e.tenant AND sh.subscription_id=e.subscription_id AND sh.revision=e.revision
       LEFT JOIN live_dispute_history dh ON dh.tenant=e.tenant AND dh.dispute_id=e.dispute_id AND dh.revision=e.revision
       LEFT JOIN live_refunds r ON r.tenant=e.tenant AND r.id=e.refund_id
       LEFT JOIN live_refund_history h ON h.tenant=e.tenant AND h.refund_id=e.refund_id AND h.revision=e.revision
       WHERE e.state IN ('queued','sending') AND e.due_at<=clock_timestamp() AND d.envelope IS NOT NULL AND NOT t.suspended
         AND (d.verified_at IS NOT NULL OR e.event='webhook.test')
         AND (($1::text IS NULL AND e.event<>'webhook.test') OR (e.tenant=$1 AND e.id=$2))
       ORDER BY e.due_at,e.id LIMIT 1 FOR UPDATE OF e SKIP LOCKED`,
            [only?.tenant ?? null, only?.id ?? null],
          )
        ).rows[0];
        if (!row) return;
        const { id, tenant, version, replays } = row;
        if (row.tries >= 6) {
          await db.query(
            "UPDATE live_deliveries SET state='dead',due_at=NULL,reason='network' WHERE tenant=$1 AND id=$2",
            [tenant, id],
          );
          return;
        }
        let material;
        try {
          material = vault.open(
            destinationContext(tenant, version),
            row.envelope,
          );
        } catch {
          // Isolate a broken keyring entry so it cannot starve another merchant.
          await db.query(
            "UPDATE live_deliveries SET state='dead',due_at=NULL,reason='unavailable' WHERE tenant=$1 AND id=$2",
            [tenant, id],
          );
          return;
        }
        const { url, secret } = material;
        await db.query(
          `UPDATE live_deliveries SET state='sending',tries=tries+1,due_at=clock_timestamp()+interval '30 seconds',attempted_at=clock_timestamp() WHERE tenant=$1 AND id=$2`,
          [tenant, id],
        );
        return {
          id,
          tenant,
          version,
          replays,
          tries: row.tries + 1,
          url,
          secret,
          message: {
            environment: "live",
            type: row.event,
            id,
            tenant,
            timestamp: row.created_at.toISOString(),
            data: row.subscription_id
              ? row.subscription
              : row.dispute_id
                ? row.dispute
                : row.refund_id
                  ? {
                      id: row.refund_id,
                      ...(row.credit_note_id
                        ? { creditNoteId: row.credit_note_id }
                        : {}),
                      paymentId: row.payment,
                      reference: row.reference,
                      provider: row.provider,
                      revision: row.revision,
                      amount: row.refund_amount,
                      currency: row.currency,
                      status: row.refund_status,
                    }
                  : row.payment
                    ? {
                        id: row.payment,
                        orderId: row.order_id,
                        revision: row.revision,
                        amount: row.amount,
                        currency: row.currency,
                        provider: row.provider,
                        method: row.method,
                        status: row.event.slice(8),
                      }
                    : null,
          },
        };
      });
    },
    finish(job, result, state, delay) {
      return transaction(async (db) => {
        if (job.message.type === "webhook.test") {
          // Serialize destination replacement with proof-of-control verification.
          await db.query(
            "SELECT 1 FROM live_destinations WHERE tenant=$1 FOR UPDATE",
            [job.tenant],
          );
        }
        const saved = await db.query(
          `UPDATE live_deliveries SET state=$6,response_code=$7,reason=$8,
        due_at=CASE WHEN $6='queued' THEN clock_timestamp()+$9*interval '1 second' END
        WHERE tenant=$1 AND id=$2 AND destination_version=$3 AND tries=$4 AND replays=$5 AND state='sending'`,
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
        );
        if (
          saved.rowCount &&
          state === "delivered" &&
          job.message.type === "webhook.test"
        )
          await db.query(
            "UPDATE live_destinations SET verified_at=clock_timestamp() WHERE tenant=$1 AND version=$2",
            [job.tenant, job.version],
          );
        return !!saved.rowCount;
      });
    },
  };
}
