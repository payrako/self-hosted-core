import { type DB, lock } from "../../../platform/postgres";
import type { Policies } from "../application/rules";
import { initial, readStoredPolicy, validatePolicy } from "./sandbox";
export const policyStore = (db: DB): Policies => ({
  lock: (tenant) => lock(db, "policy-" + tenant),
  async current(tenant) {
    await db.query(
      "INSERT INTO policies VALUES($1,1,$2) ON CONFLICT DO NOTHING",
      [tenant, initial],
    );
    const {
      rows: [row],
    } = await db.query(
      "SELECT version,policy FROM policies WHERE tenant=$1 ORDER BY version DESC LIMIT 1",
      [tenant],
    );
    return {
      version: Number(row.version),
      policy: readStoredPolicy(row.policy),
    };
  },
  async history(tenant) {
    return (
      await db.query(
        "SELECT version,policy,created_at FROM policies WHERE tenant=$1 ORDER BY version DESC LIMIT 50",
        [tenant],
      )
    ).rows;
  },
  async insert(tenant, version, rule) {
    await db.query("INSERT INTO policies VALUES($1,$2,$3)", [
      tenant,
      version,
      validatePolicy(rule),
    ]);
  },
});
