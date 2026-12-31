import { assert } from "../../../shared-kernel/rules";
import {
  health,
  route,
  validateLivePolicy,
  type LivePolicy,
  type RouteOrder,
  type Rail,
  type Probe,
} from "../../routing/public-api";
import type { Drafts, Ticket } from "./ports";
import type { RouteSession, RunRouting } from "./route-ports";
import type { LiveCollections } from "./service";

type Approved = Extract<Ticket, { kind: "routing" }>;
type Plan = Pick<Approved, "version" | "order" | "decision">;
type Options = {
  run: RunRouting;
  catalog: ReadonlyMap<string, LiveCollections>;
  drafts: Drafts;
  bucket(tenant: string, orderId: string): number;
  elapsed(): number;
};

export class LiveRouting {
  private readonly providers: string[];
  constructor(private readonly options: Options) {
    this.providers = Array.from(options.catalog.values())
      .filter((s) => s.capability.flow === "hosted")
      .map((s) => s.capability.provider);
  }
  private service(provider: string) {
    const service = this.options.catalog.get(provider);
    assert(service && this.providers.includes(provider), "unknown_connector");
    return service;
  }
  private async rails(tx: RouteSession) {
    const rails: Rail[] = [];
    for (const provider of this.providers) {
      const { minAmount, maxAmount, currencies } =
        this.service(provider).capability;
      const binding = await tx.records(provider).binding();
      const active = binding && !binding.revoked;
      const samples = active
        ? await tx.routes.samples(provider, binding.version)
        : [];
      rails.push({
        provider,
        minAmount,
        maxAmount,
        currencies,
        version: binding?.version ?? 0,
        storeId: active ? binding.store.id : null,
        ...health(samples, tx.now),
      });
    }
    return rails;
  }
  snapshot(tenant: string) {
    return this.options.run(tenant, async (tx) => {
      const revisions = await tx.routes.revisions(10);
      const initial: LivePolicy = {
        enabled: false,
        strategy: "priority",
        order: this.providers,
        overrides: [],
        fallback: true,
      };
      return {
        environment: "live",
        paused: tx.paused,
        version: revisions[0]?.version ?? 0,
        policy: revisions[0]?.policy ?? initial,
        revisions,
        rails: await this.rails(tx),
        runs: await tx.routes.recent(),
      };
    });
  }
  publish(tenant: string, version: number, policy: LivePolicy) {
    validateLivePolicy(policy, this.providers);
    return this.options.run(tenant, async (tx) => {
      assert(!tx.paused || !policy.enabled, "tenant_suspended");
      const [current] = await tx.routes.revisions(1);
      assert((current?.version ?? 0) === version, "stale_version");
      if (policy.enabled) {
        const connected = (await this.rails(tx)).some(
          (r) => r.storeId && policy.order.includes(r.provider),
        );
        assert(connected, "no_eligible_provider");
      }
      await tx.routes.publish(version + 1, policy);
      await tx.records("routing").audit("publish", String(version + 1));
    });
  }
  private async plan(
    tx: RouteSession,
    tenant: string,
    policy: LivePolicy,
    order: RouteOrder,
  ) {
    return route(
      policy,
      await this.rails(tx),
      order,
      this.options.bucket(tenant, order.orderId),
    );
  }
  preview(tenant: string, policy: LivePolicy, order: RouteOrder) {
    return this.options.run(tenant, async (tx) => ({
      decision: await this.plan(tx, tenant, policy, order),
    }));
  }
  private async active(tx: RouteSession, version: number) {
    assert(!tx.paused, "tenant_suspended");
    const [current] = await tx.routes.revisions(1);
    assert((current?.version ?? 0) === version, "stale_version");
    assert(current?.policy.enabled, "routing_disabled");
    return current.policy;
  }
  prepare(tenant: string, owner: string, version: number, order: RouteOrder) {
    return this.options.run(tenant, async (tx) => {
      const policy = await this.active(tx, version);
      await tx.routes.available(order.orderId);
      const decision = await this.plan(tx, tenant, policy, order);
      assert(decision.candidates.length, "no_eligible_provider");
      const ticket = this.options.drafts.issue({
        scope: { tenant, provider: "routing" },
        owner,
        version,
        kind: "routing",
        order,
        decision,
      });
      return { ticket, version, order, decision };
    });
  }

  // Pin the precise policy and account versions authorized at review. Never
  // recalculate a different list behind the operator's back.
  private async guard(tx: RouteSession, review: Plan) {
    await this.active(tx, review.version);
    for (const c of review.decision.candidates) {
      const binding = await tx.records(c.provider).binding();
      assert(
        binding &&
          !binding.revoked &&
          binding.version === c.version &&
          binding.store.id === c.storeId,
        "stale_version",
      );
    }
  }

  async confirm(tenant: string, owner: string, ticket: string) {
    const { run, drafts } = this.options;
    const review = await run(tenant, async (tx) => {
      if (await tx.routes.exists(ticket)) return;
      const draft = drafts.get(ticket, { tenant, provider: "routing" }, owner);
      assert(draft.kind === "routing", "setup_expired");
      await this.guard(tx, draft);
      await tx.routes.start({
        id: ticket,
        version: draft.version,
        order: draft.order,
        decision: draft.decision,
      });
      await tx.records("routing").audit("route", ticket);
      return draft;
    });
    drafts.forget(ticket);
    if (!review) return;
    await this.execute(tenant, ticket, review, run);
  }

  async checkPublished(tx: RouteSession, tenant: string, order: RouteOrder) {
    const [current] = await tx.routes.revisions(1);
    assert(current?.policy.enabled, "routing_disabled");
    const { version, policy } = current;
    const decision = await this.plan(tx, tenant, policy, order);
    assert(decision.candidates.length, "no_eligible_provider");
    return { version, decision };
  }
  // A machine grant delegates selection to the published policy. Pin
  // the same candidates and versions used by interactive approvals.
  async reservePublished(
    tx: RouteSession,
    tenant: string,
    id: string,
    order: RouteOrder,
    run: RunRouting,
  ) {
    const { version, decision } = await this.checkPublished(tx, tenant, order);
    await tx.routes.start({ id, version, order, decision });
    await tx.records("routing").audit("route", id);
    return () => this.execute(tenant, id, { version, order, decision }, run);
  }

  private async execute(
    tenant: string,
    ticket: string,
    review: Plan,
    run: RunRouting,
  ) {
    try {
      await this.dispatch(tenant, ticket, review, run);
    } catch (error) {
      // Only a preflight can be released. A committed send keeps its order
      // forever, even on cancellation, timeout or process termination.
      await run(tenant, (tx) => tx.routes.close(ticket, "stopped")).catch(
        () => undefined,
      );
      throw error;
    }
  }

  private async dispatch(
    tenant: string,
    ticket: string,
    review: Plan,
    run: RunRouting,
  ) {
    const { elapsed } = this.options;
    const { candidates } = review.decision;
    for (const c of candidates) {
      const { provider, version, storeId } = c;
      const service = this.service(provider);
      const scope = service.scope(tenant, provider);
      const account = await run(tenant, async (tx) => {
        await tx.routes.checking(ticket);
        await this.guard(tx, review);
        const db = tx.records(provider);
        const binding = await db.binding();
        assert(binding, "stale_version");
        if (
          health(await tx.routes.samples(provider, version), tx.now)
            .cooldownUntil
        )
          return;
        return db.resolve(binding);
      });
      if (!account) continue;
      const start = elapsed();
      const code = await service.probe(account);
      const probe: Probe = {
        provider,
        version,
        code,
        latencyMs: Math.max(0, Math.round(elapsed() - start)),
      };
      const dispatch = await run(tenant, async (tx) => {
        await tx.routes.checking(ticket);
        await this.guard(tx, review);
        await tx.routes.record(ticket, probe);
        if (code !== "ready") return;
        const reserved = await service.reserve(
          scope,
          { ...tx, db: tx.records(provider) },
          ticket,
          version,
          storeId,
          { ...review.order, method: "hosted" },
        );
        await tx.routes.close(ticket, "dispatched", provider);
        return reserved;
      });
      if (dispatch) return service.send(scope, dispatch);
      if (code === "mismatch" || code === "credentials") break;
    }
    await run(tenant, (tx) => tx.routes.close(ticket, "unavailable"));
  }
}
