import { assert } from "../../../shared-kernel/rules";
import type { UnitOfWork } from "../../../shared-kernel/unit-of-work";
import { collected, move, type Writer } from "../../payments/public-api";
import { checkReturn } from "../../transfers/public-api";
import type { Audit } from "../../audit/public-api";
type DisputeAction = "open" | "won" | "lost";
export interface Disputes {
  blocked(tenant: string, id: string): Promise<boolean>;
  change(tenant: string, id: string, action: DisputeAction): Promise<boolean>;
}
export class Cases {
  constructor(
    private readonly run: UnitOfWork<
      Writer & { audit: Audit; disputes: Disputes }
    >,
  ) {}
  handle(tenant: string, id: string, action: DisputeAction | "return") {
    return this.run(async (ports) => {
      const op = await ports.operations.lock(tenant, id);
      if (action === "return") {
        checkReturn(op.kind);
        if (op.state !== "returned") await move(ports, op, "returned");
      } else {
        assert(collected(op), "not_disputable");
        assert(
          await ports.disputes.change(tenant, id, action),
          "invalid_dispute_state",
        );
      }
      await ports.audit(tenant, "merchant", "simulate_" + action, id);
      return { action };
    });
  }
}
