import { open } from "../../../platform/private-values";
import type { DB } from "../../../platform/postgres";
import { hydrate, type Row } from "./postgres";
export const workQueue = (db: DB) => ({
  async claim() {
    const {
      rows: [row],
    } = await db.query<Row>(
      "SELECT * FROM operations WHERE state='queued' ORDER BY created_at,id LIMIT 1 FOR UPDATE SKIP LOCKED",
    );
    if (!row) return;
    const op = hydrate(row);
    const { request } = op;
    if (request.kind === "payment" && request.direct)
      return {
        ...op,
        request: {
          ...request,
          direct: {
            ...request.direct,
            payerPhone: open(
              request.direct.payerPhone,
              "phone:" + op.tenant + ":" + op.id,
            ),
          },
        },
      };
    return op;
  },
  async pending(age: number) {
    const { rows } = await db.query<Row>(
      `SELECT * FROM operations o WHERE state IN ('unknown','processing')
       AND updated_at<=clock_timestamp()-$1*interval '1 second'
       AND NOT EXISTS (SELECT 1 FROM attempts a WHERE a.operation=o.id AND a.tenant=o.tenant
          AND a.status='sent' AND a.next_check_at>now())
       ORDER BY updated_at LIMIT 25 FOR UPDATE SKIP LOCKED`,
      [age],
    );
    return rows.map(hydrate);
  },
  async expired(lifetimeMs: number) {
    const { rows } = await db.query<Row>(
      "SELECT * FROM operations WHERE state='requires_action' AND created_at<now()-$1*interval '1 millisecond' LIMIT 25 FOR UPDATE SKIP LOCKED",
      [lifetimeMs],
    );
    return rows.map(hydrate);
  },
  async defer(tenant: string, id: string) {
    await db.query(
      "UPDATE operations SET updated_at=now() WHERE tenant=$1 AND id=$2",
      [tenant, id],
    );
  },
});
