import type { Evidence } from "../../connectors/public-api";
import type { Attempt } from "../../execution/public-api";
import type { Operation } from "../../payments/public-api";
export function matches(
  op: Operation,
  attempt: Attempt,
  effect: Evidence | undefined,
) {
  return (
    effect?.id === attempt.id &&
    effect.tenant === op.tenant &&
    effect.operation === op.id &&
    attempt.tenant === op.tenant &&
    attempt.operation === op.id &&
    attempt.status === "sent" &&
    effect.amount === op.amount &&
    effect.currency === op.currency &&
    (!attempt.reference ||
      effect.status !== "confirmed" ||
      effect.reference === attempt.reference) &&
    attempt.provider === effect.provider
  );
}
