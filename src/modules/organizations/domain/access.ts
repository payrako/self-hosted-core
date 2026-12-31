import { assert } from "../../../shared-kernel/rules";
export const roles = ["admin", "operator", "approver", "viewer"] as const;
export type MemberRole = (typeof roles)[number];
export type Role = "owner" | MemberRole;
export type Grant = { role: MemberRole; merchant: string | null };
export type Membership = { role: Role; merchant: string | null };
export type Right = "read" | "operate" | "configure" | "approve";
export function manager(role: Role) {
  return role === "owner" || role === "admin";
}
export function allows(role: Role, right: Right) {
  switch (right) {
    case "read":
      return true;
    case "configure":
      return manager(role);
    case "operate":
      return manager(role) || role === "operator";
    case "approve":
      return role === "approver";
  }
}
export function canManage(role: Role, other: Role) {
  return role === "owner"
    ? other !== "owner"
    : role === "admin" && !manager(other);
}
export function validateGrant(actor: Role, grant: Grant, merchants: string[]) {
  assert(canManage(actor, grant.role), "forbidden");
  assert(
    grant.merchant === null ||
      (grant.role !== "admin" && merchants.includes(grant.merchant)),
    "invalid_scope",
  );
}
