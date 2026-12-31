import type { DB } from "../../../platform/postgres";
import type { Disputes } from "../application/cases";
export const disputeStore = (db: DB): Disputes => ({
  async blocked(tenant, id) {
    return Boolean(
      (
        await db.query(
          "SELECT 1 FROM disputes WHERE tenant=$1 AND operation=$2 AND status IN ('open','lost')",
          [tenant, id],
        )
      ).rowCount,
    );
  },
  async change(tenant, id, action) {
    const result =
      action === "open"
        ? await db.query(
            "INSERT INTO disputes(tenant,operation,status) VALUES($1,$2,'open') ON CONFLICT DO NOTHING",
            [tenant, id],
          )
        : await db.query(
            "UPDATE disputes SET status=$3 WHERE tenant=$1 AND operation=$2 AND status='open'",
            [tenant, id, action],
          );
    return Boolean(result.rowCount);
  },
});
