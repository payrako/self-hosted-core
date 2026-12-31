import { actorContext, machineContext } from "../../../platform/actor";
import { open, seal } from "../../../platform/private-values";
import { nextAction } from "../../../platform/action";
import { randomUUID } from "node:crypto";
import { lock, type DB } from "../../../platform/postgres";
import { assert } from "../../../shared-kernel/rules";
import { money } from "../../../shared-kernel/money";
import type { Operation } from "../domain/operation";
import type {
  Details,
  OperationStore,
  PaymentPorts,
} from "../application/ports";
export type Row = Omit<Operation, "createdAt" | "amount" | "distribution"> & {
  created_at: Date;
  amount: string;
  distribution: string[] | null;
  fingerprint: string;
};
export function hydrate(row: Row): Operation {
  const {
    tenant,
    id,
    request,
    kind,
    state,
    revision,
    parent,
    version,
    routing,
  } = row;
  return {
    tenant,
    id,
    request,
    kind,
    state,
    revision,
    parent,
    version,
    routing,
    ...money(Number(row.amount), row.currency),
    distribution: row.distribution?.map(Number) ?? null,
    createdAt: row.created_at,
  };
}
export function operationStore(db: DB): OperationStore {
  const total = async (op: Operation, settledOnly: boolean) => {
    const {
      rows: [row],
    } = await db.query(
      `SELECT coalesce(sum(amount),0) total FROM operations WHERE tenant=$1 AND parent=$2
    AND (CASE WHEN $3::boolean THEN state='succeeded' ELSE state NOT IN ('failed','expired') END)`,
      [op.tenant, op.id, settledOnly],
    );
    return Number(row.total);
  };
  return {
    async lock(tenant, id) {
      const {
        rows: [row],
      } = await db.query<Row>(
        "SELECT * FROM operations WHERE tenant=$1 AND id=$2 FOR UPDATE",
        [tenant, id],
      );
      assert(row, "not_found");
      return hydrate(row);
    },
    async findOrLock(tenant, kind, key) {
      await lock(db, JSON.stringify([tenant, kind, key]));
      const {
        rows: [row],
      } = await db.query<Row>(
        "SELECT * FROM operations WHERE tenant=$1 AND kind=$2 AND request_key=$3",
        [tenant, kind, key],
      );
      return row
        ? { operation: hydrate(row), fingerprint: row.fingerprint }
        : undefined;
    },
    async insert(draft) {
      const {
        tenant,
        key,
        request,
        fingerprint,
        state,
        routing,
        version,
        distribution,
      } = draft;
      const id = randomUUID();
      const stored =
        request.kind === "payment" && request.direct
          ? {
              ...request,
              direct: {
                ...request.direct,
                payerPhone: seal(
                  request.direct.payerPhone,
                  "phone:" + tenant + ":" + id,
                ),
              },
            }
          : request;
      const {
        rows: [row],
      } = await db.query<Row>(
        "INSERT INTO operations(id,tenant,request_key,fingerprint,kind,amount,currency,state,request,parent,routing,version,distribution,initiator,initiator_key) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *",
        [
          id,
          tenant,
          key,
          fingerprint,
          request.kind,
          request.amount,
          request.currency,
          state,
          stored,
          "parent" in request ? request.parent : null,
          routing,
          version,
          distribution,
          actorContext.getStore()?.person,
          machineContext.getStore()?.keyId,
        ],
      );
      return hydrate(row);
    },
    async initiatedByApprover(tenant, id) {
      const person = actorContext.getStore()?.person;
      return (
        !!person &&
        !!(
          await db.query(
            "SELECT 1 FROM operations o LEFT JOIN merchant_keys k ON k.tenant=o.tenant AND k.id=o.initiator_key WHERE o.tenant=$1 AND o.id=$2 AND (o.initiator=$3 OR k.creator=$3)",
            [tenant, id, person],
          )
        ).rowCount
      );
    },
    async save(next, expected) {
      const result = await db.query(
        "UPDATE operations SET state=$1,revision=$5,updated_at=clock_timestamp(),request=CASE WHEN state='queued' AND request ? 'direct' THEN request #- '{direct,payerPhone}' ELSE request END WHERE id=$2 AND tenant=$3 AND revision=$4",
        [next.state, next.id, next.tenant, expected, next.revision],
      );
      assert(result.rowCount === 1, "stale_operation");
    },
    reserved: (op) => total(op, false),
    settled: (op) => total(op, true),
    async shares(parent) {
      const { rows } = await db.query<{ distribution: string[] | null }>(
        "SELECT distribution FROM operations WHERE tenant=$1 AND parent=$2 AND state NOT IN ('failed','expired')",
        [parent.tenant, parent.id],
      );
      return rows.map((row) => row.distribution?.map(Number) ?? null);
    },
    async confirmedProvider(parent) {
      const {
        rows: [attempt],
      } = await db.query<{ provider: string }>(
        "SELECT provider FROM attempts WHERE operation=$1 AND tenant=$2 AND status='confirmed'",
        [parent.id, parent.tenant],
      );
      return attempt?.provider;
    },
  };
}

export const detailsFor =
  (db: DB): PaymentPorts["details"] =>
  async (tenant, id, order) => {
    const args = [tenant, id];
    // One claim writes several attempts with the exact same transaction timestamp.
    const rows = (
      await db.query<
        Details["attempts"][number] & { next_action: string | null }
      >(
        "SELECT id,provider,status,reference,next_action FROM attempts WHERE tenant=$1 AND operation=$2 ORDER BY array_position($3::text[],provider),created_at,id",
        [...args, order],
      )
    ).rows;
    const attempts = rows.map(({ id, provider, status, reference }) => ({
      id,
      provider,
      status,
      reference,
    }));
    const active = rows.find((a) => a.status === "sent" && a.next_action);
    const action = active?.next_action
      ? nextAction.parse(
          JSON.parse(
            open(active.next_action, "action:" + tenant + ":" + active.id),
          ),
        )
      : undefined;
    const events = (
      await db.query<Details["events"][number]>(
        "SELECT id,payload,status,tries,created_at FROM events WHERE tenant=$1 AND operation=$2 ORDER BY revision",
        args,
      )
    ).rows;
    const reviews = (
      await db.query<Details["reviews"][number]>(
        "SELECT reason,created_at FROM reviews WHERE tenant=$1 AND operation=$2",
        args,
      )
    ).rows;
    return {
      events,
      attempts,
      reviews,
      ...(action ? { nextAction: action } : {}),
    };
  };
