import type { DB } from "../../../platform/postgres";
import { assert } from "../../../shared-kernel/rules";
import { figures, type LoadedLine, type Payment } from "../domain/model";
import type { Store } from "../application/ports";
import { returnRead } from "./returns";
import { projection } from "./read";

export function settlementStore(db: DB, tenant: string, actor: string): Store {
  return {
    ...projection(db, tenant),
    returns: returnRead(db, tenant, false, (ids) => loadLines(db, tenant, ids)),
    async latestRetired(digest) {
      return (
        await db.query(
          "SELECT id FROM settlement_imports WHERE tenant=$1 AND digest=$2 AND retired_at IS NOT NULL ORDER BY retired_at DESC LIMIT 1",
          [tenant, digest],
        )
      ).rows[0]?.id;
    },
    async find(digest) {
      return (
        await db.query(
          "SELECT id FROM settlement_imports WHERE tenant=$1 AND digest=$2 AND retired_at IS NULL",
          [tenant, digest],
        )
      ).rows[0]?.id;
    },
    async resolve(data) {
      if (data.source === "bank") {
        assert(
          !(
            await db.query(
              "SELECT 1 FROM settlement_credits WHERE tenant=$1 AND entry_id=ANY($2) AND NOT retired LIMIT 1",
              [tenant, data.credits.map((c) => c.entry)],
            )
          ).rowCount,
          "settlement_duplicate",
        );
        return data;
      }
      const { provider, store, batches } = data;
      const keys = [tenant, provider, store];
      const items = batches.flatMap((b) => b.items);
      const refs = items.flatMap((x) => (x.paymentRef ? [x.paymentRef] : []));
      const payments = new Map<string, Payment>();
      if (refs.length) {
        const orders = refs
          .filter((r) => r.startsWith("order:"))
          .map((r) => r.slice(6));
        const ids = refs.filter((r) =>
          /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(r),
        );
        const result = await db.query<Payment & { reference: string }>(
          `SELECT id,reference,order_id AS "orderId",status,amount,currency
       FROM live_collections WHERE tenant=$1 AND provider=$2 AND store_id=$3
       AND (id=ANY($4::uuid[]) OR reference=ANY($5) OR order_id=ANY($6))`,
          [...keys, ids, refs, orders],
        );
        for (const p of result.rows) {
          payments.set(p.reference, p);
          payments.set(p.id, p);
          payments.set("order:" + p.orderId, p);
        }
      }
      // Some PSP reports omit payment metadata on a refund. Persist the
      // collection for aggregate checks only when an exact refund key resolves.
      // A supplied but conflicting payment reference must remain visible.
      const debits = items.flatMap((x) =>
        x.refundRef && !x.paymentRef ? [x.refundRef] : [],
      );
      const linked = new Map<string, Payment>();
      if (debits.length) {
        const result = await db.query<Payment & { refund_ref: string }>(
          `SELECT c.id,c.order_id AS "orderId",c.status,c.amount,c.currency,r.refund_ref
          FROM settlement_refund_keys r JOIN live_collections c
          ON (c.tenant,c.provider,c.store_id,c.id)=(r.tenant,r.provider,r.store_id,r.payment_id)
          WHERE r.tenant=$1 AND r.provider=$2 AND r.store_id=$3 AND r.refund_ref=ANY($4)`,
          [...keys, debits],
        );
        for (const { refund_ref, ...p } of result.rows)
          linked.set(refund_ref, p);
      }
      const allocated = new Set<string>();
      const prepared = batches.map((batch) => ({
        ...batch,
        items: batch.items.map((line) => {
          const payment = line.paymentRef
            ? (payments.get(line.paymentRef) ?? null)
            : (linked.get(line.refundRef ?? "") ?? null);
          if (payment && line.kind === "payment") {
            assert(!allocated.has(payment.id), "settlement_duplicate");
            allocated.add(payment.id);
          }
          return { ...line, payment };
        }),
      }));
      const conflicts = await db.query(
        `SELECT 1 FROM settlement_payouts WHERE tenant=$1 AND provider=$2 AND store_id=$3 AND NOT retired AND payout=ANY($4)
     UNION ALL SELECT 1 FROM settlement_items WHERE tenant=$1 AND provider=$2 AND store_id=$3 AND NOT retired AND
       (item=ANY($5) OR (kind='payment' AND collection_id=ANY($6::uuid[]))) LIMIT 1`,
        [
          ...keys,
          batches.map((b) => b.payout),
          items.map((i) => i.item),
          [...allocated],
        ],
      );
      assert(!conflicts.rowCount, "settlement_duplicate");
      return { ...data, batches: prepared };
    },
    async save(data, digest) {
      const bank = data.source === "bank";
      const receipt = await db.query(
        `INSERT INTO settlement_imports(tenant,source,digest,actor,row_count,provider,store_id) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [
          tenant,
          data.source,
          digest,
          actor,
          bank
            ? data.credits.length
            : data.batches.reduce((n, b) => n + b.items.length, 0),
          bank ? null : data.provider,
          bank ? null : data.store,
        ],
      );
      const id = receipt.rows[0].id;
      if (bank) {
        await db.query(
          `INSERT INTO settlement_credits(tenant,import_id,entry_id,reference,booked_on,currency,amount)
        SELECT $1,$2,entry,reference,date,currency,amount FROM jsonb_to_recordset($3) AS r(entry text,reference text,date date,currency text,amount bigint)`,
          [tenant, id, JSON.stringify(data.credits)],
        );
      } else {
        const keys = [tenant, id, data.provider, data.store];
        const payload = JSON.stringify(
          data.batches.map((b) => ({
            ...b,
            ...figures(b.items),
            items: b.items.map((l) => ({
              ...l,
              payment: l.payment?.id ?? null,
            })),
          })),
        );
        await db.query(
          `WITH src AS (
        SELECT * FROM jsonb_to_recordset($5) AS b(payout text,reference text,date date,currency text,declared bigint,gross bigint,fees bigint,adjustments bigint,net bigint,items jsonb)
      ), added AS (
        INSERT INTO settlement_payouts(tenant,import_id,provider,store_id,payout,reference,paid_on,currency,declared,gross,fees,adjustments,net)
        SELECT $1,$2,$3,$4,payout,reference,date,currency,declared,gross,fees,adjustments,net FROM src RETURNING id,payout
      )
      INSERT INTO settlement_items(tenant,provider,store_id,payout_id,item,kind,payment_ref,collection_id,gross,fee,net,refund_ref,original_ref)
        SELECT $1,$3,$4,added.id,l.item,l.kind,l."paymentRef",l.payment,l.gross,l.fee,l.net,l."refundRef",l."originalRef"
        FROM src JOIN added USING(payout) CROSS JOIN LATERAL jsonb_to_recordset(src.items) AS l(item text,kind text,"paymentRef" text,payment uuid,gross bigint,fee bigint,net bigint,"refundRef" text,"originalRef" text)`,
          [...keys, payload],
        );
      }
      return id;
    },
    lines: (ids) => loadLines(db, tenant, ids),
    async rule(rate) {
      const row = await db.query(
        `INSERT INTO settlement_tariffs(tenant,provider,store_id,currency,effective,bps,fixed) VALUES($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT DO NOTHING RETURNING id`,
        [
          tenant,
          rate.provider,
          rate.store,
          rate.currency,
          rate.effective,
          rate.bps,
          rate.fixed,
        ],
      );
      assert(row.rowCount, "settlement_duplicate");
      return row.rows[0].id;
    },
    async retire(kind, id) {
      const keys = [tenant, id];
      if (kind === "rate")
        return !!(
          await db.query(
            "UPDATE settlement_tariffs SET retired_at=clock_timestamp() WHERE tenant=$1 AND id=$2 AND retired_at IS NULL",
            keys,
          )
        ).rowCount;
      const result = await db.query(
        "UPDATE settlement_imports SET retired_at=clock_timestamp() WHERE tenant=$1 AND id=$2 AND retired_at IS NULL RETURNING source",
        keys,
      );
      if (!result.rowCount) return false;
      const bank = result.rows[0].source === "bank";
      const condition = bank
        ? "manual_credit IN (SELECT id FROM settlement_credits WHERE tenant=$1 AND import_id=$2)"
        : "import_id=$2";
      assert(
        !(
          await db.query(
            "SELECT 1 FROM settlement_payouts WHERE tenant=$1 AND manual_credit IS NOT NULL AND " +
              condition +
              " LIMIT 1",
            keys,
          )
        ).rowCount,
        "settlement_linked",
      );
      if (bank)
        await db.query(
          "UPDATE settlement_credits SET retired=true WHERE tenant=$1 AND import_id=$2",
          keys,
        );
      else {
        await db.query(
          "UPDATE settlement_items SET retired=true WHERE tenant=$1 AND payout_id IN (SELECT id FROM settlement_payouts WHERE tenant=$1 AND import_id=$2)",
          keys,
        );
        await db.query(
          "UPDATE settlement_payouts SET retired=true WHERE tenant=$1 AND import_id=$2",
          keys,
        );
      }
      return true;
    },
    async link(id, credit) {
      await db.query(
        "UPDATE settlement_payouts SET manual_credit=$3 WHERE tenant=$1 AND id=$2 AND NOT retired",
        [tenant, id, credit],
      );
    },
    async audit(action, target, reason, related) {
      await db.query(
        "INSERT INTO settlement_events(tenant,actor,action,target,reason,related) VALUES($1,$2,$3,$4,$5,$6)",
        [tenant, actor, action, target, reason, related],
      );
      await db.query(
        "INSERT INTO access_history(person,organization,action,subject) SELECT $1,organization,$3,$2 FROM merchant_profiles WHERE tenant=$2",
        [actor, tenant, "settlement." + action],
      );
    },
  };
}

export async function loadLines(db: DB, tenant: string, ids: string[]) {
  const map = new Map<string, LoadedLine[]>();
  if (!ids.length) return map;
  const rows = await db.query(
    `SELECT i.payout_id,i.item,i.kind,i.payment_ref AS "paymentRef",i.gross::float8,i.fee::float8,i.net::float8,
      i.refund_ref AS "refundRef",i.original_ref AS "originalRef",
      CASE WHEN r.id IS NOT NULL THEN json_build_object(
        'id',r.id,'paymentId',r.payment_id,'amount',r.amount,'currency',r.currency,'status',r.status,
        'noteId',n.id,'noteNumber',n.number,
        'originalMatches',i.original_ref IS NULL OR i.original_ref=r.original_id,
        'creditMatches',r.credit_note_id IS NULL OR (n.total=r.amount AND n.details->>'currency'=r.currency
          AND n.details->>'kind'='after_payment' AND b.payment_id=r.payment_id AND b.provider=r.provider) IS TRUE,
        'duplicate',EXISTS(SELECT 1 FROM settlement_refund_links x WHERE x.tenant=r.tenant AND x.refund_id=r.id
          AND (x.payout_id,x.item)<>(i.payout_id,i.item))
      ) END AS refund,
      CASE WHEN c.id IS NOT NULL THEN json_build_object('id',c.id,'orderId',c.order_id,'status',c.status,'amount',c.amount,'currency',c.currency) END AS payment,
      CASE WHEN i.kind IN ('refund','chargeback') THEN (SELECT sum(-d.gross)>c.amount FROM settlement_items d
        WHERE d.tenant=i.tenant AND d.collection_id=c.id AND d.kind IN ('refund','chargeback') AND NOT d.retired) END AS exceeded
      FROM settlement_items i
      LEFT JOIN settlement_refund_links m ON (m.tenant,m.payout_id,m.item)=(i.tenant,i.payout_id,i.item)
      LEFT JOIN live_refunds r ON r.tenant=m.tenant AND r.id=m.refund_id
      LEFT JOIN billing_credit_notes n ON n.tenant=r.tenant AND n.id=r.credit_note_id
      LEFT JOIN billing_invoices b ON b.tenant=n.tenant AND b.id=n.invoice_id
      LEFT JOIN live_collections c ON c.tenant=i.tenant AND c.provider=i.provider AND c.store_id=i.store_id
       AND c.id=COALESCE(i.collection_id,CASE WHEN i.payment_ref IS NULL THEN r.payment_id END)
      WHERE i.tenant=$1 AND i.payout_id=ANY($2::uuid[]) AND NOT i.retired ORDER BY i.payout_id,i.item`,
    [tenant, ids],
  );
  for (const { payout_id, ...row } of rows.rows) {
    const list = map.get(payout_id) ?? [];
    if (row.refund == null) delete row.refund;
    if (row.refundRef == null) delete row.refundRef;
    if (row.originalRef == null) delete row.originalRef;
    list.push(row as LoadedLine);
    map.set(payout_id, list);
  }
  return map;
}
