import { seal } from "../../../platform/private-values";
import { randomUUID } from "node:crypto";
import type { DB } from "../../../platform/postgres";
import { assert } from "../../../shared-kernel/rules";
import type { Attempt } from "../domain/attempt";
import type { Attempts } from "../application/attempts";
export const attemptStore = (db: DB): Attempts => ({
  async add(tenant, operation, provider, status) {
    const id = randomUUID();
    await db.query(
      "INSERT INTO attempts(id,tenant,operation,provider,status) VALUES($1,$2,$3,$4,$5)",
      [id, tenant, operation, provider, status],
    );
    return { tenant, operation, provider, status, id };
  },
  async find(tenant, id, provider) {
    return (
      await db.query<Attempt>(
        "SELECT * FROM attempts WHERE tenant=$1 AND id=$2 AND provider=$3",
        [tenant, id, provider],
      )
    ).rows[0];
  },
  async pending(tenant, operation) {
    return (
      await db.query<Attempt>(
        "SELECT * FROM attempts WHERE tenant=$1 AND operation=$2 AND status='sent'",
        [tenant, operation],
      )
    ).rows[0];
  },
  async original(tenant, parent, provider) {
    const {
      rows: [row],
    } = await db.query<{ reference: string }>(
      "SELECT reference FROM attempts WHERE tenant=$1 AND operation=$2 AND provider=$3 AND status='confirmed'",
      [tenant, parent, provider],
    );
    return row?.reference;
  },
  async waitForProvider(attempt, reference, retryAfterSeconds, action) {
    const result = await db.query(
      "UPDATE attempts SET reference=$4,next_action=coalesce($6,next_action),next_check_at=clock_timestamp()+$5*interval '1 second' WHERE id=$1 AND tenant=$2 AND operation=$3 AND status='sent' AND (reference IS NULL OR reference=$4)",
      [
        attempt.id,
        attempt.tenant,
        attempt.operation,
        reference,
        retryAfterSeconds,
        action
          ? seal(
              JSON.stringify(action),
              "action:" + attempt.tenant + ":" + attempt.id,
            )
          : null,
      ],
    );
    assert(result.rowCount === 1, "inconsistent_outcome");
  },
  async complete(attempt, status, reference) {
    const result = await db.query(
      "UPDATE attempts SET status=$1,reference=$5,next_check_at=NULL,next_action=NULL WHERE id=$2 AND tenant=$3 AND operation=$4 AND status='sent'",
      [status, attempt.id, attempt.tenant, attempt.operation, reference],
    );
    assert(result.rowCount === 1, "inconsistent_outcome");
  },
});
