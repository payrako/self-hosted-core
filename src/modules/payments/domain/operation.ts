import type { DirectPayment } from "../../../shared-kernel/direct";
import { allocate, money, type Money } from "../../../shared-kernel/money";
import { assert } from "../../../shared-kernel/rules";
import { checkTransfer, requiresApproval } from "../../transfers/public-api";
import type { Decision } from "../../routing/public-api";
import { transition, type State } from "./lifecycle";

export type Child = Money & {
  kind: "refund" | "capture" | "cancel";
  parent: string;
};
export type Intent = Money & { boundTo?: string } & (
    | { kind: "payment"; direct?: DirectPayment; capture: "auto" | "manual" }
    | { kind: "split"; beneficiaries: string[] }
    | { kind: "transfer"; from: string; to: string }
    | { kind: "payout"; to: string }
    | { kind: "recurring"; mandate: string }
    | Child
  );
export type Operation = Readonly<
  Money & {
    id: string;
    tenant: string;
    kind: Intent["kind"];
    request: Intent;
    state: State;
    revision: number;
    parent: string | null;
    distribution: number[] | null;
    version: number;
    routing: Decision;
    createdAt: Date;
  }
>;
export type Submission = {
  request: Intent;
  needsAction: boolean;
};
export function validate(request: Intent, needsAction: boolean) {
  money(request.amount, request.currency);
  if (request.kind === "transfer") checkTransfer(request.from, request.to);
  if (request.kind === "split") {
    assert(
      new Set(request.beneficiaries).size === request.beneficiaries.length,
      "duplicate_beneficiary",
    );
    allocate(request.amount, request.beneficiaries.length);
  }
  if (needsAction)
    assert(
      request.kind === "payment" || request.kind === "recurring",
      "invalid_action",
    );
  if ("parent" in request)
    assert(!request.boundTo, "parent_determines_provider");
}
export function initialState({ request, needsAction }: Submission): State {
  return requiresApproval(request.kind)
    ? "approval"
    : needsAction
      ? "requires_action"
      : "queued";
}
export function changed(op: Operation) {
  return {
    type: op.kind + "." + op.state,
    operation: op.id,
    state: op.state,
    revision: op.revision,
  };
}
export function advance(op: Operation, state: State): Operation {
  transition(op.state, state);
  return { ...op, state, revision: op.revision + 1 };
}
export function checkoutAvailable(op: Operation, now: number) {
  assert(
    op.state === "requires_action" &&
      now - op.createdAt.getTime() < checkoutLifetimeMs,
    "link_unavailable",
  );
}
export const checkoutLifetimeMs = 15 * 60 * 1000;
export function outcome(op: Operation, success: boolean): State {
  if (!success) return "failed";
  return op.request.kind === "payment" && op.request.capture === "manual"
    ? "authorized"
    : "succeeded";
}
export function collected(op: Operation) {
  return (
    ["payment", "recurring", "split", "capture"].includes(op.kind) &&
    op.state === "succeeded"
  );
}
