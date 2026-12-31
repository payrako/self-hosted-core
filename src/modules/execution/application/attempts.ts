import type { NextAction } from "../../../shared-kernel/direct";
import { settle, type Writer, type Operation } from "../../payments/public-api";
import { checkOutcome, type Attempt, type Result } from "../domain/attempt";
export interface Attempts {
  add(
    tenant: string,
    operation: string,
    provider: string,
    status: "not_sent" | "sent",
  ): Promise<Attempt>;
  find(
    tenant: string,
    id: string,
    provider: string,
  ): Promise<Attempt | undefined>;
  pending(tenant: string, operation: string): Promise<Attempt | undefined>;
  waitForProvider(
    attempt: Attempt,
    reference: string,
    retryAfterSeconds: number,
    action?: NextAction,
  ): Promise<void>;
  complete(
    attempt: Attempt,
    status: Result | "not_sent",
    reference: string | null,
  ): Promise<void>;
  original(
    tenant: string,
    parent: string,
    provider: string,
  ): Promise<string | undefined>;
}
export type Settlement = Writer & { attempts: Attempts };
export async function confirm(
  ports: Settlement,
  op: Operation,
  attempt: Attempt,
  status: Result,
  reference = attempt.id,
) {
  checkOutcome(attempt, op);
  await ports.attempts.complete(attempt, status, reference);
  await settle(ports, op, status === "confirmed");
}
