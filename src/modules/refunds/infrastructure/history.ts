import type { DB } from "../../../platform/postgres";
import { assert } from "../../../shared-kernel/rules";
import { apply, type Refund } from "../domain/live";
import type { RefundAnswer, RefundProof } from "../../connectors/public-api";

export const fields = `id,provider,payment_id AS "paymentId",store_id AS store,original_id AS original,provider_id AS external,
reference,requested,credit_note_id AS "creditNoteId",amount,currency,reason,status,revision,created_at AS "createdAt",updated_at AS "updatedAt"`;
export async function record(
  db: DB,
  tenant: string,
  r: Refund,
  source: string,
  actor: string | null,
) {
  const args = [tenant, r.id, r.revision, r.status, source];
  await db.query(
    "INSERT INTO live_refund_history(tenant,refund_id,revision,status,source) VALUES ($1,$2,$3,$4,$5)",
    args,
  );
  await db.query(
    "INSERT INTO credential_events(tenant,actor,action,subject) VALUES($1,$2,$3,$4)",
    [tenant, actor, "live.refund." + r.status, r.provider + "/" + r.id],
  );
  await db.query(
    `INSERT INTO live_deliveries(tenant,provider,collection_id,refund_id,revision,destination_version,event)
 SELECT $1,$4,$5,$2,$3,d.version,'refund.updated' FROM live_destinations d
 JOIN live_refund_settings s ON s.tenant=d.tenant AND s.destination_version=d.version
 WHERE d.tenant=$1 AND d.verified_at IS NOT NULL`,
    [tenant, r.id, r.revision, r.provider, r.paymentId],
  );
}
export async function change(
  db: DB,
  tenant: string,
  id: string,
  answer: RefundAnswer,
  source: string,
) {
  const r = (
    await db.query<Refund>(
      `SELECT ${fields} FROM live_refunds WHERE tenant=$1 AND id=$2 FOR UPDATE`,
      [tenant, id],
    )
  ).rows[0];
  assert(r, "not_found");
  // Some Standard notifications carry the payment reference instead of the
  // modification reference. Bind an early one only after the PSP supplies its ID.
  if (answer.status === "pending" && answer.external && !r.external) {
    const proof = await db.query<{ event: "accepted" | "failed" | "reversed" }>(
      `SELECT event FROM live_refund_evidence
 WHERE tenant=$1 AND provider=$2 AND store_id=$3 AND original_id=$4 AND external_id=$5
 AND amount=$6 AND currency=$7 AND (reference=$8 OR reference=$9 OR event IN ('failed','reversed'))
 AND event IN ('accepted','failed','reversed')
 ORDER BY CASE event WHEN 'reversed' THEN 0 WHEN 'failed' THEN 1 ELSE 2 END LIMIT 1`,
      [
        tenant,
        r.provider,
        r.store,
        r.original,
        answer.external,
        r.amount,
        r.currency,
        r.id,
        r.paymentId,
      ],
    );
    if (proof.rows[0]) answer = { ...answer, status: proof.rows[0].event };
  }
  const next = apply(r, answer);
  if (!next) {
    if (
      source === "lookup" &&
      r.status === "succeeded" &&
      answer.status === "succeeded" &&
      r.external === answer.external
    )
      await db.query(
        "UPDATE live_refunds SET next_check=NULL WHERE tenant=$1 AND id=$2 AND next_check>clock_timestamp()",
        [tenant, id],
      );
    return r;
  }
  const row = (
    await db.query<Refund>(
      `UPDATE live_refunds SET status=$3,provider_id=$4,revision=revision+1,updated_at=clock_timestamp(),
 next_check=CASE WHEN provider='stripe' AND $3 IN ('pending','unknown') THEN clock_timestamp()+interval '20 seconds' END
 WHERE tenant=$1 AND id=$2 RETURNING ${fields}`,
      [tenant, id, next.status, next.external],
    )
  ).rows[0];
  await record(db, tenant, row, source, null);
  return row;
}
export async function evidence(
  db: DB,
  tenant: string,
  provider: string,
  store: string,
  n: RefundProof,
) {
  const { original, external, reference, amount, currency, event } = n;
  if (event === "wake") {
    await db.query(
      `UPDATE live_refunds SET next_check=clock_timestamp() WHERE tenant=$1 AND provider=$2 AND store_id=$3 AND original_id=$4
   AND id::text=$5 AND amount=$6 AND currency=$7 AND (provider_id IS NULL OR provider_id=$8) AND status NOT IN ('failed','reversed')`,
      [
        tenant,
        provider,
        store,
        original,
        reference,
        amount,
        currency,
        external,
      ],
    );
    return;
  }
  const saved = await db.query(
    `INSERT INTO live_refund_evidence(tenant,provider,store_id,original_id,event,external_id,reference,amount,currency)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING`,
    [
      tenant,
      provider,
      store,
      original,
      event,
      external,
      reference,
      amount,
      currency,
    ],
  );
  if (
    !saved.rowCount ||
    event === "authorized" ||
    event === "blocked" ||
    event === "captured"
  )
    return;
  // A signed modification reference can arrive before the POST response, including after a timeout.
  const row = (
    await db.query<{ id: string }>(
      `SELECT id FROM live_refunds WHERE tenant=$1 AND provider=$2 AND store_id=$3 AND original_id=$4
 AND amount=$5 AND currency=$6 AND (provider_id=$7 OR (provider_id IS NULL AND id::text=$8)) AND (id::text=$8 OR payment_id::text=$8 OR ($9 IN ('failed','reversed') AND provider_id=$7)) FOR UPDATE`,
      [
        tenant,
        provider,
        store,
        original,
        amount,
        currency,
        external,
        reference,
        event,
      ],
    )
  ).rows[0];
  if (row)
    await change(db, tenant, row.id, { status: event, external }, "webhook");
}
