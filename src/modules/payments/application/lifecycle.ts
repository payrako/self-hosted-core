import { advance, changed, outcome, type Operation } from "../domain/operation";
import type { State } from "../domain/lifecycle";
import type { Writer } from "./ports";

export async function move(ports: Writer, op: Operation, state: State) {
  const next = advance(op, state);
  await ports.operations.save(next, op.revision);
  await ports.notify(next.tenant, changed(next));
  return next;
}
export async function settle(ports: Writer, op: Operation, success: boolean) {
  if (success && op.parent && op.kind !== "refund") {
    const parent = await ports.operations.lock(op.tenant, op.parent);
    if (op.kind === "cancel") await move(ports, parent, "canceled");
    else if (
      (await ports.operations.settled(parent)) + op.amount ===
      parent.amount
    )
      await move(ports, parent, "captured");
  }
  return move(ports, op, outcome(op, success));
}
