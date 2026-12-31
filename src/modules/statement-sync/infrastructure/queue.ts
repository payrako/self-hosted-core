import { randomUUID } from "node:crypto";
import { transaction, lock, type DB } from "../../../platform/postgres";
import { assert } from "../../../shared-kernel/rules";
import type { Sealer } from "../../credentials/public-api";
import { sourceContext, type Source } from "../domain/source";
import type { Options, Job, Page, Result } from "../application/ports";
import { columns, checkAccount } from "./catalog";

type Ports = {
  authorize: (db: DB, tenant: string, actor: string) => Promise<void>;
  ingest: (db: DB, job: Job, page: Page) => Promise<Result>;
};
async function current(db: DB, { source: s, id }: Job) {
  const row = (
    await db.query(
      `SELECT envelope FROM statement_sources
  WHERE tenant=$1 AND id=$2 AND version=$3 AND state='active' AND lease=$4
    AND lease_until>clock_timestamp() FOR UPDATE`,
      [s.tenant, s.id, s.version, id],
    )
  ).rows[0];
  return row;
}

async function failed(
  db: DB,
  { source: s, id }: Job,
  code: string,
  delay: number,
) {
  await db.query(
    `UPDATE statement_sources SET failures=failures+1,last_error=$3,
  lease=NULL,lease_until=NULL,state=CASE WHEN $4::integer>0 THEN 'active' ELSE 'attention' END,
  due_at=CASE WHEN $4::integer>0 THEN clock_timestamp()+$4::int*interval '1 second' END
  WHERE tenant=$1 AND id=$2`,
    [s.tenant, s.id, code, delay],
  );
  await db.query(
    `UPDATE statement_runs SET finished_at=clock_timestamp(),outcome=$3,code=$4
  WHERE tenant=$1 AND id=$2`,
    [s.tenant, id, delay ? "retry" : "attention", code],
  );
}

export function queue(
  vault: Sealer,
  { authorize, ingest }: Ports,
): Pick<Options, "claim" | "keys" | "commit" | "fail"> {
  async function authorized<T>(
    job: Job,
    work: (db: DB, envelope: ReturnType<Sealer["seal"]>) => Promise<T>,
  ) {
    const s = job.source;
    return transaction(async (db) => {
      await authorize(db, s.tenant, s.actor);
      await lock(db, "live:" + s.tenant);
      await checkAccount(
        db,
        s.tenant,
        s.provider && s.store ? { provider: s.provider, store: s.store } : null,
      );
      const row = await current(db, job);
      assert(row, "stale_version");
      return work(db, row.envelope);
    });
  }
  return {
    claim: () =>
      transaction(async (db) => {
        const s = (
          await db.query<
            Source & { now: number }
          >(`SELECT ${columns},floor(extract(epoch FROM clock_timestamp()))::float8 AS now
     FROM statement_sources s WHERE s.state='active' AND s.due_at<=clock_timestamp()
     AND (lease IS NULL OR lease_until<=clock_timestamp())
     AND EXISTS(SELECT 1 FROM tenants t WHERE t.tenant=s.tenant AND NOT t.suspended)
     ORDER BY s.due_at,s.id LIMIT 1 FOR UPDATE OF s SKIP LOCKED`)
        ).rows[0];
        if (!s) return;
        if (s.busy)
          await db.query(
            "UPDATE statement_runs SET outcome='expired',finished_at=clock_timestamp() WHERE tenant=$1 AND source_id=$2 AND finished_at IS NULL",
            [s.tenant, s.id],
          );
        const id = randomUUID();
        await db.query(
          "UPDATE statement_sources SET lease=$3,lease_until=clock_timestamp()+interval '90 seconds' WHERE tenant=$1 AND id=$2",
          [s.tenant, s.id, id],
        );
        await db.query(
          "INSERT INTO statement_runs(tenant,source_id,id,outcome,start_position) VALUES($1,$2,$3,'running',$4)",
          [s.tenant, s.id, id, s.position],
        );
        return { source: s, id, now: s.now };
      }),
    keys: (job) =>
      authorized(job, async (_, envelope) =>
        vault.open(sourceContext(job.source), envelope),
      ),
    commit: (job, page) =>
      authorized(job, async (db) => {
        const { source: s, id } = job;
        const result = await ingest(db, job, page);
        if (result.conflict) return failed(db, job, "sync_conflict", 0);
        const delay = page.more ? 5 : s.minutes * 60;
        const code = result.added
          ? "imported"
          : page.waiting
            ? "waiting"
            : "unchanged";
        const update = await db.query(
          `UPDATE statement_sources SET position=$3,failures=0,last_error=NULL,
    last_success=clock_timestamp(),due_at=clock_timestamp()+$4::integer*interval '1 second',
    lease=NULL,lease_until=NULL WHERE tenant=$1 AND id=$2 AND lease_until>clock_timestamp()`,
          [s.tenant, s.id, page.next, delay],
        );
        assert(update.rowCount, "stale_version");
        await db.query(
          `UPDATE statement_runs SET outcome=$3,end_position=$4,added=$5,ignored=$6,import_id=$7,finished_at=clock_timestamp()
    WHERE tenant=$1 AND id=$2`,
          [
            s.tenant,
            id,
            code,
            page.next,
            result.added,
            result.ignored,
            result.id ?? null,
          ],
        );
      }),
    fail: (job, code, delay) =>
      transaction(async (db) => {
        if (await current(db, job)) await failed(db, job, code, delay);
      }),
  };
}
