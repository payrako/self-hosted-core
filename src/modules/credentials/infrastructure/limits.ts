import type { DB } from "../../../platform/postgres";
import { effective, type Ceilings, type ApiLimits } from "../domain/limits";
export async function readLimits(db: DB, tenant: string, caps: Ceilings) {
  const {
    rows: [row],
  } = await db.query<ApiLimits>(
    'SELECT version,accepting,daily_limit AS "dailyLimit",direct_max AS "directMax",hosted_max AS "hostedMax" FROM live_api_limits WHERE tenant=$1 ORDER BY version DESC LIMIT 1',
    [tenant],
  );
  return effective(row, caps);
}
export async function saveLimits(
  db: DB,
  tenant: string,
  actor: string,
  limits: ApiLimits,
) {
  const { version, accepting, dailyLimit, directMax, hostedMax } = limits;
  await db.query(
    `INSERT INTO live_api_limits(tenant,version,accepting,daily_limit,direct_max,hosted_max,actor)
 VALUES($1,$2,$3,$4,$5,$6,$7)`,
    [tenant, version, accepting, dailyLimit, directMax, hostedMax, actor],
  );
}
