import { lock, type DB } from "../../../platform/postgres";
import type { Choice } from "../domain/environment";
type Row = Choice & { tenant: string };
export async function choices(db: DB, session: string) {
  const { rows } = await db.query<Row>(
    "SELECT tenant,environment,version FROM console_environments WHERE session_id=$1",
    [session],
  );
  return new Map(rows.map((row) => [row.tenant, row]));
}

// Lock the absent first choice too. Both runtimes take the same lock at command admission.
export async function currentChoice(
  db: DB,
  session: string,
  tenant: string,
  serialize: boolean,
) {
  if (serialize) await lock(db, "console:" + session + ":" + tenant);
  const { rows } = await db.query<Choice>(
    "SELECT environment,version FROM console_environments WHERE session_id=$1 AND tenant=$2",
    [session, tenant],
  );
  return rows[0] as Choice | undefined;
}

export async function saveChoice(
  db: DB,
  person: string,
  session: string,
  tenant: string,
  next: Choice,
) {
  await db.query(
    `INSERT INTO console_environments(session_id,tenant,environment,version) VALUES($1,$2,$3,$4)
    ON CONFLICT(session_id,tenant) DO UPDATE SET environment=excluded.environment,version=excluded.version,changed_at=now()`,
    [session, tenant, next.environment, next.version],
  );
  await db.query(
    `INSERT INTO access_history(person,organization,action,subject)
   SELECT $1,organization,$3,tenant FROM merchant_profiles WHERE tenant=$2`,
    [person, tenant, "environment." + next.environment],
  );
}
