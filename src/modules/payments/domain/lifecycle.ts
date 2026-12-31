import { assert } from "../../../shared-kernel/rules";
export const statuses = [
  "requires_action",
  "approval",
  "queued",
  "processing",
  "unknown",
  "authorized",
  "captured",
  "canceled",
  "expired",
  "succeeded",
  "failed",
  "returned",
] as const;
export type State = (typeof statuses)[number];
const transitions: Partial<Record<State, State[]>> = {
  requires_action: ["queued", "expired"],
  approval: ["queued", "canceled"],
  queued: ["processing", "failed"],
  processing: ["unknown", "authorized", "succeeded", "failed"],
  unknown: ["succeeded", "authorized", "failed"],
  authorized: ["captured", "canceled", "expired"],
  succeeded: ["returned"],
};
export function transition(from: State, to: State) {
  assert(transitions[from]?.includes(to), "invalid_transition");
}
