import type { UnitOfWork } from "../../../shared-kernel/unit-of-work";
import type { Processor } from "../../connectors/public-api";
import { move, type Operation } from "../../payments/public-api";
import type { Accounts } from "../../merchants/public-api";
import { confirm, type Settlement } from "./attempts";
type Ports = Settlement & {
  accounts: Accounts;
  claim(): Promise<Operation | undefined>;
};
async function claim(ports: Ports, processor: Processor) {
  const op = await ports.claim();
  if (!op) return;
  const { enabled } = await ports.accounts.settings(op.tenant);
  for (const [index, provider] of op.routing.order.entries()) {
    const eligible =
      enabled.includes(provider) &&
      processor.supports(provider, op.request, index);
    const parentReference =
      op.parent && eligible
        ? await ports.attempts.original(op.tenant, op.parent, provider)
        : undefined;
    const allowed = eligible && (!op.parent || Boolean(parentReference));
    const attempt = await ports.attempts.add(
      op.tenant,
      op.id,
      provider,
      allowed ? "sent" : "not_sent",
    );
    if (allowed) {
      await move(ports, op, "processing");
      return { attempt, op, parentReference };
    }
  }
  await move(ports, op, "failed");
  return undefined;
}

export class Execution {
  constructor(
    private readonly run: UnitOfWork<Ports>,
    private readonly processor: Processor,
  ) {}
  async processNext() {
    const job = await this.run((ports) => claim(ports, this.processor));
    if (!job) return false;
    const { op, attempt } = job;
    // A thrown transport error leaves a durable processing attempt for reconciliation.
    const result = await this.processor.send({
      parentReference: job.parentReference,
      id: attempt.id,
      provider: attempt.provider,
      tenant: op.tenant,
      operation: op.id,
      amount: op.amount,
      currency: op.currency,
      request: op.request,
    });
    await this.run(async (ports) => {
      const current = await ports.operations.lock(op.tenant, op.id);
      // A slow dispatch may outlast the first inconclusive lookup.
      if (current.state !== "processing" && current.state !== "unknown") return;
      if (result.status === "not_sent") {
        await ports.attempts.complete(attempt, "not_sent", null);
        await move(ports, current, "failed");
        return;
      }
      if (result.status === "pending") {
        await ports.attempts.waitForProvider(
          attempt,
          result.reference,
          result.retryAfterSeconds,
          result.nextAction,
        );
        return;
      }
      if (result.status === "unknown") {
        if (current.state === "processing")
          await move(ports, current, "unknown");
        return;
      }
      await confirm(
        ports,
        current,
        attempt,
        result.status,
        result.status === "confirmed" ? result.reference : undefined,
      );
    });
    return true;
  }
}
