import { assert } from "../../../shared-kernel/rules";
export type Attempt = {
  tenant: string;
  operation: string;
  id: string;
  provider: string;
  reference?: string | null;
  status: "sent" | "not_sent" | "confirmed" | "declined";
};
export type Result = "confirmed" | "declined";
export function checkOutcome(
  attempt: Attempt,
  { tenant, id, state }: { tenant: string; id: string; state: string },
) {
  assert(
    attempt.tenant === tenant &&
      attempt.operation === id &&
      attempt.status === "sent" &&
      (state === "processing" || state === "unknown"),
    "inconsistent_outcome",
  );
}
