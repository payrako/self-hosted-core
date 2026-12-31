import { assert } from "../../../shared-kernel/rules";
export type Actor = "merchant" | "approver";
export type Principal = { actor: Actor; tenant: string };
export function requireRole(principal: Principal, role: Actor) {
  assert(principal.actor === role, "forbidden");
  return principal.tenant;
}
