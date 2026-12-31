import type { UnitOfWork } from "../../../shared-kernel/unit-of-work";
import { confirm, type Settlement } from "../../execution/public-api";
import {
  checkoutLifetimeMs,
  move,
  type Operation,
} from "../../payments/public-api";
import type { EvidenceReader } from "../../connectors/public-api";
import { matches } from "../domain/match";
type Ports = Settlement & {
  pending(age: number): Promise<Operation[]>;
  expired(lifetimeMs: number): Promise<Operation[]>;
  defer(tenant: string, id: string): Promise<void>;
  review(tenant: string, id: string, reason: string): Promise<void>;
};
async function lease(ports: Ports, age: number) {
  const jobs = [];
  for (const op of await ports.pending(age)) {
    const attempt = await ports.attempts.pending(op.tenant, op.id);
    await ports.defer(op.tenant, op.id);
    jobs.push({ op, attempt });
  }
  for (const op of await ports.expired(checkoutLifetimeMs))
    await move(ports, op, "expired");
  return jobs;
}
type Job = Awaited<ReturnType<typeof lease>>[number];
export class Reconciliation {
  constructor(
    private readonly run: UnitOfWork<Ports>,
    private readonly lookup: EvidenceReader,
  ) {}
  async reconcile(age = 10) {
    const jobs = await this.run((ports) => lease(ports, age));
    // Bound transport concurrency independently of the pool size.
    for (let i = 0; i < jobs.length; i += 4)
      await Promise.all(jobs.slice(i, i + 4).map((job) => this.resolve(job)));
    return jobs.length;
  }
  private async resolve({ op, attempt }: Job) {
    const { tenant, id, amount, currency } = op;
    const effect = attempt
      ? await this.lookup(
          {
            tenant,
            operation: id,
            id: attempt.id,
            provider: attempt.provider,
            amount,
            currency,
          },
          attempt.reference ?? undefined,
        )
      : undefined;
    await this.run(async (ports) => {
      const current = await ports.operations.lock(tenant, id);
      // A webhook or another worker can settle while lookup is in flight.
      if (current.revision !== op.revision || current.state !== op.state)
        return;
      const pending = await ports.attempts.pending(tenant, id);
      // The dispatch response may have recorded a provider ID during this lookup.
      if (
        pending?.id !== attempt?.id ||
        pending?.reference !== attempt?.reference
      )
        return;
      if (effect?.status === "pending") {
        if (pending && pending.reference === effect.reference)
          await ports.attempts.waitForProvider(
            pending,
            effect.reference,
            effect.retryAfterSeconds,
          );
        else await ports.review(tenant, id, "mismatch");
        return;
      }
      if (pending && effect && matches(current, pending, effect)) {
        await confirm(
          ports,
          current,
          pending,
          effect.status,
          effect.status === "confirmed"
            ? effect.reference
            : (pending.reference ?? undefined),
        );
        return;
      }
      if (current.state === "processing") await move(ports, current, "unknown");
      await ports.review(tenant, id, effect ? "mismatch" : "missing");
    });
  }
}
