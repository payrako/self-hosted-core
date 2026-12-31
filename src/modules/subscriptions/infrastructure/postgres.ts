import { randomUUID } from "node:crypto";
import { lock, type DB } from "../../../platform/postgres";
import { Schedule } from "../../../transport/v1/schemas";
import type { ScheduleStore } from "../application/schedules";
export const scheduleStore = (db: DB): ScheduleStore => ({
  async create(tenant, key, config, hash) {
    await lock(db, "schedule-" + tenant + key);
    return (
      await db.query(
        "INSERT INTO schedules(id,tenant,request_key,fingerprint,next_at,config) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(tenant,request_key) DO UPDATE SET request_key=excluded.request_key RETURNING id,fingerprint,status",
        [randomUUID(), tenant, key, hash, config.first, config],
      )
    ).rows[0];
  },
  async update(tenant, id, status) {
    return (
      await db.query(
        "UPDATE schedules SET status=$1 WHERE tenant=$2 AND id=$3 AND status<>'revoked' RETURNING id,status",
        [status, tenant, id],
      )
    ).rows[0];
  },
  async due() {
    const {
      rows: [row],
    } = await db.query(
      "SELECT s.* FROM schedules s JOIN tenants t USING(tenant) WHERE status='active' AND NOT t.suspended AND cardinality(t.enabled)>0 AND next_at<=now() AND NOT EXISTS(SELECT 1 FROM usage_daily u WHERE u.tenant=s.tenant AND u.day=(now() AT TIME ZONE 'UTC')::date AND u.commands>=t.daily_limit) ORDER BY next_at LIMIT 1 FOR UPDATE OF s SKIP LOCKED",
    );
    if (row)
      return {
        tenant: row.tenant,
        id: row.id,
        next_at: row.next_at,
        config: Schedule.parse(row.config),
      };
    return undefined;
  },
  async advance({ tenant, id, config }) {
    await db.query(
      `UPDATE schedules SET next_at=((next_at AT TIME ZONE $1)+$2*interval '1 day') AT TIME ZONE $1 WHERE id=$3 AND tenant=$4`,
      [config.timezone, config.periodDays, id, tenant],
    );
  },
});
