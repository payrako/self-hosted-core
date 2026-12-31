import { allocate } from "../../../shared-kernel/money";
import { assert } from "../../../shared-kernel/rules";
import type { UnitOfWork } from "../../../shared-kernel/unit-of-work";
import {
  checkoutAvailable,
  collected,
  type Operation,
  type Submission,
} from "../domain/operation";
import { move } from "./lifecycle";
import type { PaymentPorts } from "./ports";
import { capacity, submit } from "./submit";

export function view(op: Operation) {
  const {
    id,
    kind,
    amount,
    currency,
    state,
    parent,
    version,
    routing,
    revision,
    createdAt,
    request,
  } = op;
  const split =
    request.kind === "split"
      ? allocate(amount, request.beneficiaries.length)
      : (op.distribution ?? undefined);
  return {
    id,
    kind,
    amount,
    currency,
    state,
    parent,
    version,
    routing,
    revision,
    createdAt: createdAt.toISOString(),
    split,
  };
}
export class Payments {
  constructor(
    private readonly run: UnitOfWork<PaymentPorts>,
    private readonly now: () => number = Date.now,
  ) {}
  create(tenant: string, key: string, command: Submission) {
    return this.run(async (ports) =>
      view(await submit(ports, tenant, key, command)),
    );
  }
  detail(tenant: string, id: string) {
    return this.run(async (ports) => {
      const op = await ports.operations.lock(tenant, id);
      const actions =
        collected(op) || op.state === "authorized"
          ? (await capacity(ports, op)).actions()
          : [];
      return {
        ...view(op),
        actions,
        ...(await ports.details(tenant, id, op.routing.order)),
      };
    });
  }
  approve(tenant: string, id: string) {
    return this.run(async (ports) => {
      const op = await ports.operations.lock(tenant, id);
      assert(op.state === "approval", "not_approvable");
      assert(
        !(await ports.operations.initiatedByApprover(tenant, id)),
        "forbidden",
      );
      await ports.audit(tenant, "approver", "approve", id);
      return view(await move(ports, op, "queued"));
    });
  }
  checkout(tenant: string, id: string, confirm: boolean) {
    return this.run(async (ports) => {
      const op = await ports.operations.lock(tenant, id);
      checkoutAvailable(op, this.now());
      if (!confirm) return { amount: op.amount, currency: op.currency };
      await move(ports, op, "queued");
      return { accepted: true };
    });
  }
}
