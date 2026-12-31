import { recheck } from "./access";
import { transaction, type DB } from "../platform/postgres";
import { directFingerprint } from "../platform/private-values";
import { fingerprint } from "../platform/crypto";
import { submission } from "../transport/v1/commands";
import { auditLog } from "../modules/audit/infrastructure/postgres";
import type { Processor } from "../modules/connectors/public-api";
import {
  gateway,
  lookupFor,
} from "../modules/connectors/infrastructure/gateway";
import { catalog } from "../psp";
import { Cases } from "../modules/disputes/public-api";
import { disputeStore } from "../modules/disputes/infrastructure/postgres";
import { Execution, Outcomes } from "../modules/execution/public-api";
import { attemptStore } from "../modules/execution/infrastructure/postgres";
import { Merchants } from "../modules/merchants/public-api";
import { managedAccounts, resolveCredential } from "./credentials";
import { Payments } from "../modules/payments/public-api";
import {
  operationStore,
  detailsFor,
} from "../modules/payments/infrastructure/postgres";
import { workQueue } from "../modules/payments/infrastructure/queue";
import { Reconciliation } from "../modules/reconciliation/public-api";
import { reviewFor } from "../modules/reconciliation/infrastructure/postgres";
import { Routing } from "../modules/routing/public-api";
import { policyStore } from "../modules/routing/infrastructure/postgres";
import { snapshotFor } from "../modules/routing/infrastructure/sandbox";
import { Subscriptions } from "../modules/subscriptions/public-api";
import { scheduleStore } from "../modules/subscriptions/infrastructure/postgres";
import { Notifications, type Receiver } from "../modules/webhooks/public-api";
import {
  enqueue,
  outboxFor,
  receiveOnce,
} from "../modules/webhooks/infrastructure/postgres";

// The composition root is the only place that knows all the concrete adapters.
export const sandboxSnapshot = snapshotFor(catalog);
export function bind(db: DB) {
  const disputes = disputeStore(db);
  return {
    ...workQueue(db),
    fingerprint: (data: unknown) =>
      data && typeof data === "object" && "direct" in data
        ? directFingerprint(data)
        : fingerprint(data),
    operations: operationStore(db),
    details: detailsFor(db),
    accounts: managedAccounts(db),
    audit: auditLog(db),
    attempts: attemptStore(db),
    policies: policyStore(db),
    snapshot: sandboxSnapshot,
    disputes,
    blocked: disputes.blocked,
    schedules: scheduleStore(db),
    review: reviewFor(db),
    notify: enqueue(db),
    outbox: outboxFor(db),
    receive: receiveOnce(db),
  };
}
export function unitOfWork<T>(
  run: (ports: ReturnType<typeof bind>) => Promise<T>,
) {
  return transaction(async (db) => {
    await recheck(db);
    return run(bind(db));
  });
}
export function services(
  processor: Processor = gateway(catalog, resolveCredential),
  receiver?: Receiver,
) {
  return {
    payments: new Payments(unitOfWork),
    merchants: new Merchants(unitOfWork, catalog.providers),
    routing: new Routing(unitOfWork),
    cases: new Cases(unitOfWork),
    execution: new Execution(unitOfWork, processor),
    outcomes: new Outcomes(unitOfWork),
    reconciliation: new Reconciliation(
      unitOfWork,
      lookupFor(catalog, resolveCredential),
    ),
    subscriptions: new Subscriptions(
      unitOfWork,
      ({ amount, currency, mandate }) =>
        submission({ kind: "recurring", amount, currency, mandate }),
    ),
    notifications: new Notifications(unitOfWork, receiver),
  };
}
