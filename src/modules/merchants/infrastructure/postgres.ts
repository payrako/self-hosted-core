import type { DB } from "../../../platform/postgres";
import { assert } from "../../../shared-kernel/rules";
import type { Accounts, Settings } from "../application/accounts";
export const accountStore = (db: DB): Accounts => ({
  async settings(tenant) {
    const {
      rows: [row],
    } = await db.query<Settings>(
      "SELECT enabled,suspended,daily_limit FROM tenants WHERE tenant=$1 FOR SHARE",
      [tenant],
    );
    assert(row, "unknown_tenant");
    return row;
  },
  async consume(tenant, limit) {
    const result = await db.query(
      `INSERT INTO usage_daily(tenant,day) VALUES ($1,(now() AT TIME ZONE 'UTC')::date)
 ON CONFLICT(tenant,day) DO UPDATE SET commands=usage_daily.commands+1 WHERE usage_daily.commands<$2 RETURNING commands`,
      [tenant, limit],
    );
    return Boolean(result.rowCount);
  },
  async setEnabled(tenant, provider, enabled) {
    await db.query(
      "UPDATE tenants SET enabled=CASE WHEN $3 THEN array_append(array_remove(enabled,$2),$2) ELSE array_remove(enabled,$2) END WHERE tenant=$1",
      [tenant, provider, enabled],
    );
  },
});
