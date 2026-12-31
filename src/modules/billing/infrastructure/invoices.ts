import type { DB } from "../../../platform/postgres";
import { assert } from "../../../shared-kernel/rules";
import type { Sealer } from "../../credentials/public-api";
import type { Store } from "../application/ports";
import { invoiceAmounts } from "../domain/fiscal";
import type { Invoice } from "../domain/billing";
import { customerContext } from "../public-api";
function projection(capturedCollections: string) {
  const state = `CASE WHEN p.status='confirmed' THEN CASE WHEN i.provider='adyen' AND NOT EXISTS (SELECT 1 FROM (${capturedCollections}) evidence WHERE evidence.id=i.payment_id) THEN 'authorized' ELSE 'paid' END
 WHEN i.status='open' AND i.due_at<=now()-interval '1 day' THEN 'overdue'
 WHEN i.status IN ('processing','review') AND p.status IN ('declined','rejected') THEN 'overdue' ELSE i.status END`;
  const sql = `SELECT i.id,i.number,i.subscription_id AS "subscriptionId",i.provider,i.payment_id AS "paymentId",i.cycle,i.issued_at,i.due_at,i.period_end,i.details,(SELECT sum(n.total)::int FROM billing_credit_notes n WHERE n.tenant=i.tenant AND n.invoice_id=i.id) AS credited,${state} AS status
 FROM billing_invoices i JOIN live_subscriptions s ON s.tenant=i.tenant AND s.id=i.subscription_id
 LEFT JOIN live_collections p ON p.tenant=i.tenant AND p.provider=i.provider AND p.id=i.payment_id
 WHERE i.tenant=$1 AND (NOT $2 OR s.key_id IS NOT NULL) AND ($3::uuid IS NULL OR i.subscription_id=$3)`;
  return { state, sql };
}
type Row = Pick<
  Invoice,
  | "id"
  | "number"
  | "subscriptionId"
  | "provider"
  | "paymentId"
  | "status"
  | "cycle"
> & {
  credited: number | null;
  issued_at: Date;
  due_at: Date;
  period_end: Date | null;
  details: Pick<
    Invoice,
    | "currency"
    | "reference"
    | "product"
    | "plan"
    | "total"
    | "net"
    | "amount"
    | "tax"
    | "taxBps"
    | "adjustment"
  >;
};
function map({
  issued_at,
  due_at,
  period_end,
  details,
  credited,
  ...r
}: Row): Invoice {
  return {
    ...r,
    ...details,
    ...(credited ? { credited, balance: details.total - credited } : {}),
    amountDue: ["open", "overdue"].includes(r.status)
      ? details.total - (credited ?? 0)
      : 0,
    issuedAt: issued_at.toISOString(),
    dueAt: due_at.toISOString(),
    periodEnd: period_end?.toISOString() ?? null,
  };
}
type Invoices = Pick<
  Store,
  | "issued"
  | "issue"
  | "update"
  | "invoice"
  | "invoices"
  | "document"
  | "reminders"
>;
export function invoiceStore(
  db: DB,
  tenant: string,
  machine: boolean,
  now: Date,
  vault: Sealer,
  capturedCollections: string,
): Invoices {
  const { state, sql } = projection(capturedCollections);
  const invoice = async (id: string, sid?: string) => {
    const row = (
      await db.query<Row>(sql + " AND i.id=$4", [
        tenant,
        machine,
        sid ?? null,
        id,
      ])
    ).rows[0];
    assert(row, "not_found");
    return map(row);
  };
  return {
    invoice,
    async issued(id, cycle) {
      const row = (
        await db.query<Row>(sql + " AND i.cycle=$4", [
          tenant,
          machine,
          id,
          cycle,
        ])
      ).rows[0];
      return row ? map(row) : undefined;
    },
    async invoices(q, sid) {
      const rows = await db.query<Row>(
        sql +
          ` AND ($4::text IS NULL OR s.reference=$4) AND ($5::text IS NULL OR (${state})=$5)
 AND ($6::uuid IS NULL OR (i.issued_at,i.id)<(SELECT issued_at,id FROM billing_invoices WHERE tenant=$1 AND id=$6)) ORDER BY i.issued_at DESC,i.id DESC LIMIT $7`,
        [
          tenant,
          machine,
          sid ?? null,
          q.reference ?? null,
          q.status ?? null,
          q.after ?? null,
          (q.limit ?? 20) + 1,
        ],
      );
      return rows.rows.map(map);
    },
    async issue(s, a, settings, due, end) {
      const { plan } = a,
        { profile, channelVersion } = settings,
        year = now.getUTCFullYear();
      assert(profile, "billing_disabled");
      const details = {
        product: plan.product,
        plan: plan.name,
        reference: s.reference,
        currency: plan.currency,
        ...invoiceAmounts(plan, a.adjustment, a.basket),
      };
      const r = await db.query(
        `INSERT INTO billing_numbers(tenant,year,counter) VALUES($1,$2,1) ON CONFLICT(tenant,year) DO UPDATE SET counter=billing_numbers.counter+1 RETURNING counter`,
        [tenant, year],
      );
      const number =
        "INV-" + year + "-" + String(r.rows[0].counter).padStart(6, "0");
      const id = (
        await db.query(
          `INSERT INTO billing_invoices(tenant,number,subscription_id,cycle,provider,issued_at,due_at,period_end,details,seller,total,status) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'open') RETURNING id`,
          [
            tenant,
            number,
            s.id,
            s.paid + 1,
            s.provider,
            now,
            due,
            end,
            details,
            profile,
            details.total,
          ],
        )
      ).rows[0].id;
      if (settings.enabled && a.notify && profile.channelId && channelVersion)
        await db.query(
          `INSERT INTO billing_reminders(tenant,invoice_id,channel_id,channel_version,days,due_at)
 SELECT $1,$2,$3,$4,d,$5::timestamptz+d*interval '24 hours' FROM unnest($6::int[]) AS d`,
          [tenant, id, profile.channelId, channelVersion, due, profile.days],
        );
      return invoice(id);
    },
    async update(id, cycle, status, payment) {
      const r = await db.query(
        `UPDATE billing_invoices SET status=$4,payment_id=coalesce($5,payment_id)
 WHERE tenant=$1 AND subscription_id=$2 AND cycle=$3 AND ($4<>'void' OR status IN ('open','overdue')) RETURNING id`,
        [tenant, id, cycle, status, payment ?? null],
      );
      if (status !== "void") assert(r.rowCount, "billing_conflict");
      if (status === "authorized" || status === "paid")
        await db.query(
          "UPDATE billing_accounts SET adjustment=0,change_pending=false WHERE tenant=$1 AND subscription_id=$2",
          [tenant, id],
        );
      if (status === "authorized" || status === "paid" || status === "void")
        await db.query(
          `UPDATE billing_reminders r SET state='cancelled',finished_at=now() FROM billing_invoices i WHERE i.tenant=$1 AND i.subscription_id=$2 AND i.cycle=$3 AND r.tenant=i.tenant AND r.invoice_id=i.id AND r.state='queued'`,
          [tenant, id, cycle],
        );
    },
    async document(invoice) {
      const row = (
        await db.query(
          `SELECT i.seller,a.customer FROM billing_invoices i JOIN billing_accounts a USING(tenant,subscription_id) WHERE i.tenant=$1 AND i.id=$2`,
          [tenant, invoice.id],
        )
      ).rows[0];
      const customer = JSON.parse(
        vault.open(
          customerContext(tenant, invoice.subscriptionId),
          row.customer,
        ).data,
      );
      return { invoice, seller: row.seller, customer };
    },
    async reminders(id) {
      return (
        await db.query(
          "SELECT id,days,due_at,state,failure FROM billing_reminders WHERE tenant=$1 AND invoice_id=$2 ORDER BY days",
          [tenant, id],
        )
      ).rows.map(({ due_at, ...r }) => ({ ...r, dueAt: due_at.toISOString() }));
    },
  };
}
