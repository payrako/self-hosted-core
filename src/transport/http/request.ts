import {
  authenticate,
  requireRole,
  type Actor,
} from "../../modules/identity/public-api";
import type { Request } from "express";
import { z } from "zod";
import { assert } from "../../shared-kernel/rules";
export const uuid = (value: string) => z.uuid().parse(value);
import { type Scope } from "../../modules/credentials/public-api";
import { machineContext, actorContext } from "../../platform/actor";
import {
  allows,
  type Role,
  type Right,
} from "../../modules/organizations/public-api";
export function canOperate() {
  const machine = machineContext.getStore();
  if (machine) return machine.scopes.includes("payments");
  const actor = actorContext.getStore();
  return !actor || allows(actor.role as Role, "operate");
}
export function user(
  req: Request,
  actor: Actor = "merchant",
  right: Right = "operate",
  permission?: Scope,
) {
  const machine = machineContext.getStore();
  if (machine) {
    const scope = right === "read" ? "read" : permission;
    assert(
      actor === "merchant" && scope && machine.scopes.includes(scope),
      "forbidden",
    );
    return machine.tenant;
  }
  const ctx = actorContext.getStore();
  if (ctx) {
    assert(
      allows(ctx.role as Role, actor === "approver" ? "approve" : right),
      "forbidden",
    );
    return ctx.tenant;
  }
  return requireRole(authenticate(req.headers.authorization), actor);
}
export function key(req: Request) {
  const value = req.get("Idempotency-Key");
  assert(value && !value.startsWith("due:"), "idempotency_required");
  return value;
}
