import { randomUUID } from "node:crypto";
import { assert } from "../../../shared-kernel/rules";
import type { DB } from "../../../platform/postgres";
import type { Sealer } from "../../credentials/public-api";
import type { Catalog } from "../application/ports";
import { sourceContext, type Account, type Source } from "../domain/source";

export const columns = `id,tenant,label,driver,host,binding,provider,store_id AS store,actor,version,key_version AS "keyVersion",
 interval_minutes AS minutes,state,origin::float8,position::float8,failures,lease IS NOT NULL AS busy`;
const accounts = `SELECT provider,store_id AS store FROM live_provider_secrets WHERE tenant=$1 AND revoked_at IS NULL`;

export async function checkAccount(
  db: DB,
  tenant: string,
  account: Account | null,
) {
  if (!account) return;
  assert(
    (
      await db.query(accounts + " AND provider=$2 AND store_id=$3 FOR SHARE", [
        tenant,
        account.provider,
        account.store,
      ])
    ).rowCount,
    "sync_account",
  );
}

export function catalog(
  db: DB,
  tenant: string,
  actor: string,
  paused: boolean,
  vault: Sealer,
): Catalog {
  async function audit(action: string, id: string) {
    const key = "source_" + action;
    await db.query(
      "INSERT INTO settlement_events(tenant,actor,action,target) VALUES($1,$2,$3,$4)",
      [tenant, actor, key, id],
    );
    await db.query(
      "INSERT INTO access_history(person,organization,action,subject) SELECT $1,organization,$3,$2 FROM merchant_profiles WHERE tenant=$2",
      [actor, tenant, "settlement." + key],
    );
  }
  return {
    async list(page) {
      const sources = (
        await db.query(
          `SELECT ${columns},to_json(last_success) AS "lastSuccess",to_json(due_at) AS due,last_error AS error
      FROM statement_sources WHERE tenant=$1 AND state<>'removed' ORDER BY created_at DESC,id`,
          [tenant],
        )
      ).rows;
      const runs = (
        await db.query(
          `SELECT r.id,r.source_id AS source,s.label,r.outcome,r.code,to_json(r.started_at) AS started,
       to_json(r.finished_at) AS finished,r.added,r.ignored,r.import_id AS "importId",r.start_position::float8 AS start,
       r.end_position::float8 AS "end"
       FROM statement_runs r JOIN statement_sources s ON r.tenant=s.tenant AND r.source_id=s.id
       WHERE r.tenant=$1 ORDER BY r.started_at DESC,r.id LIMIT 21 OFFSET $2`,
          [tenant, page * 20],
        )
      ).rows;
      return {
        kind: "snapshot",
        paused,
        sources,
        runs: runs.slice(0, 20),
        more: runs.length > 20,
        accounts: (await db.query(accounts + " ORDER BY provider", [tenant]))
          .rows,
      };
    },
    async get(id) {
      const source = (
        await db.query<Source>(
          "SELECT " +
            columns +
            " FROM statement_sources WHERE tenant=$1 AND id=$2 FOR UPDATE",
          [tenant, id],
        )
      ).rows[0];
      assert(source, "not_found");
      return source;
    },
    async create(setup, { host, origin, binding, account, keys }) {
      assert(!paused, "tenant_suspended");
      await checkAccount(db, tenant, account);
      assert(
        (
          await db.query(
            "SELECT 1 FROM statement_sources WHERE tenant=$1 AND state<>'removed' LIMIT 20",
            [tenant],
          )
        ).rows.length < 20,
        "sync_limit",
      );
      const id = randomUUID();
      const envelope = vault.seal(
        sourceContext({ tenant, id, binding, keyVersion: 1 }),
        keys,
      );
      const result = await db.query(
        `INSERT INTO statement_sources(tenant,id,label,driver,host,provider,store_id,binding,actor,envelope,interval_minutes,origin,position)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$12) ON CONFLICT DO NOTHING`,
        [
          tenant,
          id,
          setup.label,
          setup.driver,
          host,
          account?.provider,
          account?.store,
          binding,
          actor,
          envelope,
          setup.minutes,
          origin,
        ],
      );
      assert(result.rowCount, "sync_duplicate");
      await audit("create", id);
    },
    async change(s, cmd, state) {
      const { id } = s;
      assert(
        !paused || cmd.action === "disconnect" || cmd.action === "pause",
        "tenant_suspended",
      );
      if (state === "active" && s.provider && s.store)
        await checkAccount(db, tenant, {
          provider: s.provider,
          store: s.store,
        });
      let envelope;
      if (cmd.action === "rotate") {
        const { rows } = await db.query(
          "SELECT envelope FROM statement_sources WHERE tenant=$1 AND id=$2",
          [tenant, id],
        );
        const credentials = vault.open(sourceContext(s), rows[0].envelope);
        envelope = vault.seal(
          sourceContext({ ...s, keyVersion: s.keyVersion + 1 }),
          { ...credentials, secret: cmd.secret },
        );
      }
      if (s.busy)
        await db.query(
          "UPDATE statement_runs SET outcome='cancelled',finished_at=clock_timestamp() WHERE tenant=$1 AND source_id=$2 AND finished_at IS NULL",
          [tenant, id],
        );
      await db.query(
        `UPDATE statement_sources SET version=version+1,state=$3,actor=$4,
       envelope=CASE WHEN $3='removed' THEN NULL ELSE coalesce($5::jsonb,envelope) END,
       key_version=key_version+CASE WHEN $5::jsonb IS NULL THEN 0 ELSE 1 END,
       interval_minutes=$6,lease=NULL,lease_until=NULL,
       failures=CASE WHEN $3='attention' THEN failures ELSE 0 END,
       last_error=CASE WHEN $3='attention' THEN last_error END,
       due_at=CASE WHEN $3='active' THEN clock_timestamp() END
       WHERE tenant=$1 AND id=$2`,
        [
          tenant,
          id,
          state,
          actor,
          envelope ?? null,
          cmd.action === "schedule" ? cmd.minutes : s.minutes,
        ],
      );
      await audit(cmd.action, id);
    },
  };
}
