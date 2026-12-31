import type { VerifiedOutcome } from "../../connectors/public-api";
import { assert } from "../../../shared-kernel/rules";
import type { UnitOfWork } from "../../../shared-kernel/unit-of-work";
import { confirm, type Settlement } from "./attempts";
type Ports = Settlement & {
  receive(tenant: string, provider: string, eventId: string): Promise<boolean>;
  review(tenant: string, operation: string, reason: string): Promise<void>;
};
type Outcome =
  | VerifiedOutcome
  | {
      attempt: string;
      provider: string;
      eventId: string;
      outcome: "succeeded" | "failed";
    };
export class Outcomes {
  constructor(private readonly run: UnitOfWork<Ports>) {}
  ingest(tenant: string, event: Outcome) {
    return this.run(async (ports) => {
      const { provider, eventId } = event;
      if (!(await ports.receive(tenant, provider, eventId)))
        return { duplicate: true };
      const reference = await ports.attempts.find(
        tenant,
        event.attempt,
        provider,
      );
      assert(reference, "not_found");
      const op = await ports.operations.lock(tenant, reference.operation);
      if ("operation" in event) {
        assert(
          event.tenant === tenant &&
            event.operation === op.id &&
            event.amount === op.amount &&
            event.currency === op.currency &&
            (op.request.kind !== "payment" ||
              !op.request.direct ||
              event.paymentMethod === op.request.direct.paymentMethod),
          "inconsistent_outcome",
        );
      }
      // Dispatch or reconciliation may have committed while this receipt waited on the lock.
      const attempt = await ports.attempts.find(
        tenant,
        event.attempt,
        provider,
      );
      assert(attempt, "not_found");
      const differentReference =
        "reference" in event &&
        attempt.reference &&
        attempt.reference !== event.reference;
      if (attempt.status === "sent")
        assert(!differentReference, "inconsistent_outcome");
      const status = event.outcome === "succeeded" ? "confirmed" : "declined";
      if (op.state === "processing" || op.state === "unknown")
        await confirm(
          ports,
          op,
          attempt,
          status,
          "reference" in event ? event.reference : undefined,
        );
      else if (
        differentReference ||
        (attempt.status === "confirmed") !== (status === "confirmed")
      )
        await ports.review(tenant, op.id, "contradictory_event");
      return { duplicate: false };
    });
  }
}
