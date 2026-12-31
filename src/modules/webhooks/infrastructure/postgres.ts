import { randomUUID } from "node:crypto";
import type { DB } from "../../../platform/postgres";
import type { Writer } from "../../payments/public-api";
import type { Outbox, Delivery } from "../application/notifications";
export const enqueue =
  (db: DB): Writer["notify"] =>
  async (tenant, change) => {
    const id = randomUUID();
    const payload = { id, ...change, environment: "sandbox" };
    await db.query(
      "INSERT INTO events(id,tenant,operation,revision,payload) VALUES($1,$2,$3,$4,$5)",
      [id, tenant, change.operation, change.revision, payload],
    );
  };
export const receiveOnce =
  (db: DB) => async (tenant: string, provider: string, eventId: string) => {
    const saved = await db.query(
      "INSERT INTO inbox(tenant,source,event_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING",
      [tenant, provider, eventId],
    );
    return Boolean(saved.rowCount);
  };
export const outboxFor = (db: DB): Outbox => ({
  async lease() {
    const result =
      await db.query<Delivery>(`UPDATE events SET due=now()+interval '30 seconds',tries=tries+1
 WHERE id=(SELECT id FROM events WHERE status='queued' AND due<=now() ORDER BY due LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING id,tenant,tries,payload`);
    return result.rows[0];
  },
  async finish(event, status, delay) {
    await db.query(
      "UPDATE events SET status=$1,due=now()+$2*interval '1 second' WHERE id=$3 AND tries=$4 AND status='queued' AND tenant=$5",
      [status, delay, event.id, event.tries, event.tenant],
    );
  },
  async replay(tenant, id) {
    const result = await db.query(
      "UPDATE events SET status='queued',tries=0,due=now() WHERE id=$1 AND tenant=$2 AND status='dead'",
      [id, tenant],
    );
    return Boolean(result.rowCount);
  },
});
