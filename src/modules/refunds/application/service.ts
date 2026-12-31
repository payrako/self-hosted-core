import { assert, isRequestKey } from "../../../shared-kernel/rules";
import { summary, replay, type Intent } from "../domain/live";
import type { Ports, Store, Access, SettingChange, Query } from "./ports";
import { RefundExecution } from "./execution";
const admin = { kind: "admin" } as const;
async function page(tx: Store, q: Query) {
  const items = await tx.list(q);
  const data = items.slice(0, q.limit).map(summary);
  return {
    data,
    nextCursor: items.length > q.limit ? data[data.length - 1].id : null,
  };
}
export class LiveRefunds {
  readonly execution: RefundExecution;
  constructor(private readonly ports: Ports) {
    this.execution = new RefundExecution(ports);
  }
  async grant(key: string, scope: "read" | "refunds"): Promise<Access> {
    return { kind: "key", grant: await this.ports.authenticate(key, scope) };
  }
  panel(query = "", after?: string) {
    return this.ports.run(admin, async (tx) => {
      const settings = await tx.settings(),
        items = await tx.targets(query, after);
      const payments = items
        .slice(0, 15)
        .map((t) =>
          this.execution.describe(
            t,
            settings.enabled && tx.available && !tx.paused,
          ),
        );
      return {
        environment: "live" as const,
        available: tx.available,
        paused: tx.paused,
        mfa: await tx.mfa(),
        ...settings,
        payments,
        nextCursor: items.length > 15 ? payments[14].paymentId : null,
        history: await page(tx, { limit: 15 }),
      };
    });
  }
  configure(change: SettingChange) {
    return this.ports.run(admin, async (tx) => {
      assert(await tx.mfa(), "mfa_setup_required");
      if (change.enabled) assert(!tx.paused && tx.available, "refund_disabled");
      const before = await tx.settings();
      assert(
        before.version === change.version &&
          before.destinationVersion === change.destinationVersion,
        "stale_version",
      );
      assert(
        !change.subscribe || !!before.destinationVersion,
        "invalid_request",
      );
      await tx.save(change);
    });
  }
  list(scope: Access, q: Query) {
    return this.ports.run(scope, (tx) => page(tx, q));
  }
  get(scope: Access, id: string) {
    return this.ports.run(scope, async (tx) => summary(await tx.get(id)));
  }
  balance(scope: Access, id: string) {
    return this.ports.run(scope, async (tx) =>
      this.execution.describe(
        await tx.target(id),
        tx.available && !tx.paused && (await tx.settings()).enabled,
      ),
    );
  }
  async submit(scope: Access, key: string, i: Intent, expected?: number) {
    assert(
      scope.kind === "admin" ||
        (scope.kind === "key" && scope.grant.scopes.includes("refunds")),
      "forbidden",
    );
    assert(isRequestKey(key), "idempotency_required");
    const plan = async (tx: Store) => {
      if (scope.kind === "admin") assert(await tx.mfa(), "mfa_setup_required");
      const existing = await tx.prior(key, i);
      if (existing)
        return {
          reply: { refund: replay(existing, i), replayed: true },
        } as const;

      return {
        plan: await this.execution.plan(tx, i, expected),
      } as const;
    };
    const initial = await this.ports.run(scope, plan);
    if (initial.reply) return initial.reply;
    const proof = await initial.plan.verify();
    const reservation = await this.ports.run(scope, async (tx) => {
      const current = await plan(tx);
      if (current.reply) return current;
      assert(proof, "refund_unverified");
      return current.plan.reserve(key, i, proof);
    });
    if ("reply" in reservation) return reservation.reply;
    await reservation.dispatch();
    return { refund: await this.get(scope, reservation.id), replayed: false };
  }
  async refresh(scope: Access, id: string) {
    const claim = await this.ports.run(scope, async (tx) => {
      const r = await tx.get(id),
        gateway = this.ports.gateway(r.provider);
      if (!gateway?.lookup) return;
      return tx.claim(id, scope.kind === "admin");
    });
    if (claim) {
      const gw = this.ports.gateway(claim.order.provider);
      let result;
      try {
        result = await gw?.lookup?.(claim.account, claim.order, claim.external);
      } catch {
        /* Read failure is inconclusive. */
      }
      if (result)
        await this.ports.run(scope, (tx) => tx.result(id, result, "lookup"));
    }
    return this.get(scope, id);
  }
  async poll() {
    await Promise.all(
      (await this.ports.due()).map(({ tenant, id }) =>
        this.refresh({ kind: "worker", tenant }, id),
      ),
    );
  }
}
