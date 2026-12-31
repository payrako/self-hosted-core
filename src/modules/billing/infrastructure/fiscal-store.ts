import type { DB } from "../../../platform/postgres";
import { assert } from "../../../shared-kernel/rules";
import type { Store } from "../application/ports";
import type {
  CreditAmounts,
  CreditNote,
  NoteSummary,
  TaxRule,
} from "../domain/fiscal";

const columns = `id,country,category,version,label,tax_bps AS "taxBps",treatment,basis,enabled FROM billing_tax_rules WHERE tenant=$1`;
function rule(row: TaxRule) {
  assert(row, "not_found");
  return { ...row, basis: row.basis ?? undefined };
}
const selectNotes =
  "SELECT id,number,issued_at,details FROM billing_credit_notes WHERE tenant=$1 AND invoice_id=$2";
function map(row: {
  id: string;
  number: string;
  issued_at: Date;
  details: CreditAmounts;
}): CreditNote {
  return {
    ...row.details,
    id: row.id,
    number: row.number,
    issuedAt: row.issued_at.toISOString(),
  };
}
type FiscalStore = Pick<
  Store,
  "rules" | "rule" | "publish" | "notes" | "note" | "credit" | "summaries"
>;
export function fiscalStore(
  db: DB,
  tenant: string,
  now: Date,
  refunds: Store["refunds"],
): FiscalStore {
  return {
    async rules(country) {
      const r = await db.query<TaxRule>(
        "SELECT DISTINCT ON(country,category) " +
          columns +
          " AND ($2::text IS NULL OR country=$2) ORDER BY country,category,version DESC",
        [tenant, country ?? null],
      );
      return r.rows.map(rule);
    },
    async rule(id) {
      return rule(
        (
          await db.query<TaxRule>("SELECT " + columns + " AND id=$2", [
            tenant,
            id,
          ])
        ).rows[0],
      );
    },
    async publish(input) {
      const {
        country,
        category,
        version,
        label,
        taxBps,
        treatment,
        basis,
        enabled,
      } = input;
      const r = await db.query(
        `INSERT INTO billing_tax_rules(tenant,country,category,version,label,tax_bps,treatment,basis,enabled)
 SELECT $1,$2,$3,$4::int+1,$5,$6,$7,$8,$9
 WHERE $4=COALESCE((SELECT max(version) FROM billing_tax_rules WHERE tenant=$1 AND country=$2 AND category=$3),0)
 AND ($4>0 OR (SELECT count(DISTINCT (country,category)) FROM billing_tax_rules WHERE tenant=$1)<1000)
 ON CONFLICT DO NOTHING RETURNING id`,
        [
          tenant,
          country,
          category,
          version,
          label,
          taxBps,
          treatment,
          basis ?? null,
          enabled,
        ],
      );
      assert(r.rowCount, "stale_version");
      return r.rows[0].id;
    },
    async notes(id) {
      const rows = (
        await db.query(selectNotes + " ORDER BY issued_at,number", [tenant, id])
      ).rows.map(map);
      const history = await refunds.history(rows.map((n) => n.id));
      return rows.map((n) => ({ ...n, refunds: history.get(n.id) }));
    },
    async summaries(ids) {
      const out = new Map<string, NoteSummary[]>();
      if (!ids.length) return out;
      const rows = await db.query(
        "SELECT invoice_id,id,number,issued_at,total FROM billing_credit_notes WHERE tenant=$1 AND invoice_id=ANY($2::uuid[]) ORDER BY issued_at,number",
        [tenant, ids],
      );
      const history = await refunds.history(rows.rows.map((n) => n.id));
      for (const { invoice_id, issued_at, ...row } of rows.rows) {
        const list = out.get(invoice_id) ?? [];
        list.push({
          ...row,
          refundStatus: history.get(row.id)?.at(-1)?.status,
          issuedAt: issued_at.toISOString(),
        } as NoteSummary);
        out.set(invoice_id, list);
      }
      return out;
    },
    async note(id, invoiceId) {
      const r = await db.query(selectNotes + " AND id=$3", [
        tenant,
        invoiceId,
        id,
      ]);
      assert(r.rowCount, "not_found");
      return {
        ...map(r.rows[0]),
        refunds: (await refunds.history([id])).get(id),
      };
    },
    async credit(input) {
      const year = now.getUTCFullYear();
      const counter = await db.query(
        "INSERT INTO billing_credit_numbers(tenant,year,counter) VALUES($1,$2,1) ON CONFLICT(tenant,year) DO UPDATE SET counter=billing_credit_numbers.counter+1 RETURNING counter",
        [tenant, year],
      );
      const number =
        "CN-" + year + "-" + String(counter.rows[0].counter).padStart(6, "0");
      const r = await db.query(
        `INSERT INTO billing_credit_notes(tenant,invoice_id,number,issued_at,total,details)
 SELECT $1,$2,$3,$4,$5,$6 FROM billing_invoices i WHERE i.tenant=$1 AND i.id=$2
 AND $5::int<=i.total-COALESCE((SELECT sum(n.total) FROM billing_credit_notes n WHERE n.tenant=i.tenant AND n.invoice_id=i.id),0)
 RETURNING id`,
        [tenant, input.invoiceId, number, now, input.total, input],
      );
      assert(r.rowCount, "credit_limit");
      return { id: r.rows[0].id, number };
    },
  };
}
