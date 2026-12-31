import { pool, transaction, type DB } from "../../../platform/postgres";
import { assert } from "../../../shared-kernel/rules";
import { book, type Publish } from "./book";
import type { SettlementRead } from "./evidence";
import type { Book } from "../application/service";

type Session = <T>(
  tenant: string,
  write: boolean,
  fn: (db: DB, actor: string, paused: boolean) => Promise<T>,
) => Promise<T>;

export function runtime(
  session: Session,
  read: SettlementRead & { publish: Publish },
) {
  async function run<T>(
    tenant: string,
    write: boolean,
    fn: (book: Book) => Promise<T>,
  ) {
    return session(tenant, write, async (db, actor, paused) => {
      if (write)
        await db.query(
          "INSERT INTO reconciliation_watch(tenant) VALUES($1) ON CONFLICT DO NOTHING",
          [tenant],
        );
      return fn(await book(db, tenant, actor, paused, read, write));
    });
  }
  async function claim(fn: (book: Book) => Promise<void>) {
    let tenant: string | undefined;
    try {
      return await transaction(async (db) => {
        // Consistent evidence, including fee rules, independent of payment dispatch locks.
        await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
        const {
          rows: [row],
        } = await db.query(`SELECT w.tenant FROM reconciliation_watch w
     JOIN tenants t USING(tenant) JOIN merchant_profiles m USING(tenant)
     JOIN organizations o ON o.id=m.organization
     WHERE NOT t.suspended AND NOT o.archived AND w.due_at<=clock_timestamp()
     ORDER BY w.due_at,w.tenant LIMIT 1 FOR UPDATE OF w SKIP LOCKED`);
        if (!row) return false;
        tenant = row.tenant;
        assert(tenant, "not_found");
        await fn(await book(db, tenant, null, false, read, true));
        return true;
      });
    } catch (e) {
      if ((e as { code?: string })?.code === "40001") return false;
      if (tenant)
        await pool.query(
          "UPDATE reconciliation_watch SET failed=true,due_at=clock_timestamp()+interval '1 minute' WHERE tenant=$1 AND due_at<=clock_timestamp()",
          [tenant],
        );
      throw e;
    }
  }
  return { run, claim };
}
// Discover active merchants lazily, including those with no open browser.
export async function discover() {
  await pool.query(`INSERT INTO reconciliation_watch(tenant)
 SELECT m.tenant FROM merchant_profiles m WHERE NOT EXISTS(SELECT FROM reconciliation_watch w WHERE w.tenant=m.tenant)
 AND (EXISTS(SELECT FROM settlement_imports i WHERE i.tenant=m.tenant)
 OR EXISTS(SELECT FROM live_collections c WHERE c.tenant=m.tenant)
 OR EXISTS(SELECT FROM live_receipts r WHERE r.tenant=m.tenant)
 OR EXISTS(SELECT FROM statement_sources s WHERE s.tenant=m.tenant))
 ORDER BY m.tenant LIMIT 100 ON CONFLICT DO NOTHING`);
}
