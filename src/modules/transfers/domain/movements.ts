import { assert } from "../../../shared-kernel/rules";
export function checkTransfer(from: string, to: string) {
  assert(from !== to, "same_account");
}
export function checkReturn(kind: string) {
  assert(kind === "payout" || kind === "transfer", "not_returnable");
}
export function requiresApproval(kind: string) {
  return kind === "payout";
}
