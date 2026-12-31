import { assert, isRequestKey } from "../../../shared-kernel/rules";
import { admit } from "../../merchants/public-api";
import { plan, pinOriginal } from "../../routing/public-api";
import {
  changed,
  collected,
  initialState,
  validate,
  type Operation,
  type Submission,
} from "../domain/operation";
import { Capacity } from "../domain/reservation";
import type { Admission } from "./ports";

export async function capacity(
  ports: Pick<Admission, "operations" | "blocked">,
  parent: Operation,
) {
  const reserved = await ports.operations.reserved(parent);
  const disputed =
    collected(parent) && (await ports.blocked(parent.tenant, parent.id));
  return new Capacity(parent, reserved, disputed);
}
export async function submit(
  ports: Admission,
  tenant: string,
  key: string,
  command: Submission,
) {
  assert(isRequestKey(key), "invalid_idempotency_key");
  const { request, needsAction } = command;
  const fingerprint = ports.fingerprint(request);
  validate(request, needsAction);
  const { operations } = ports;
  const old = await operations.findOrLock(tenant, request.kind, key);
  if (old) {
    assert(old.fingerprint === fingerprint, "idempotency_conflict");
    return old.operation;
  }
  const { enabled } = await admit(
    ports.accounts,
    tenant,
    !("parent" in request),
  );
  const decision = await plan(ports, tenant, request, key, enabled);
  let distribution = null;
  if ("parent" in request) {
    // Lock before reading any reservations. The child insert below holds the reservation.
    const parent = await operations.lock(tenant, request.parent);
    const room = await capacity(ports, parent);
    room.check(request);
    const provider = await operations.confirmedProvider(parent);
    assert(provider, "missing_confirmation");
    const prior =
      parent.kind === "split" ? await operations.shares(parent) : [];
    distribution = room.distribution(request, prior);
    decision.routing = pinOriginal(decision.routing, provider, enabled);
  }
  assert(decision.routing.order.length, "no_eligible_provider");
  const op = await operations.insert({
    ...command,
    fingerprint,
    tenant,
    key,
    ...decision,
    distribution,
    state: initialState(command),
  });
  await ports.notify(tenant, changed(op));
  return op;
}
