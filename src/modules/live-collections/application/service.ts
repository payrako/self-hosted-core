import { assert } from "../../../shared-kernel/rules";
import type {
  AccessKeys,
  LiveAccount,
  LiveResult,
  Webhook,
} from "../../connectors/public-api";
import {
  identity,
  open,
  transition,
  validateOrder,
  type Scope,
  type Collection,
  type Order,
} from "../domain/collection";
import { assess } from "../domain/evidence";
import { retryDelay } from "../../reconciliation/public-api";
import type { Probe } from "../../routing/public-api";
import type { Binding, Session, Options } from "./ports";

function current(binding: Binding | undefined, version: number) {
  assert(
    binding && !binding.revoked && binding.version === version,
    "stale_version",
  );
  return binding;
}

export class LiveCollections {
  constructor(private readonly options: Options) {}
  get recurring() {
    return this.gateway.recurring;
  }
  private get gateway() {
    return this.options.gateway;
  }
  scope(tenant: string, provider: string) {
    assert(provider === this.gateway.id, "unknown_connector");
    return { tenant, provider };
  }
  snapshot(scope: Scope) {
    return this.options.run(scope, true, async ({ db, paused }) => {
      const binding = await db.binding();
      return {
        environment: "live" as const,
        provider: scope.provider,
        paused,
        version: binding?.version ?? 0,
        maxAmount: this.options.max,
        methods: this.gateway.methods,
        phonePattern: this.gateway.phonePattern,
        currencies: this.gateway.currencies,
        minAmount: this.gateway.minAmount,
        webhookPath: "/hooks/live/" + scope.tenant + "/" + scope.provider,
        binding: binding && !binding.revoked ? binding : null,
        collections: await db.history(),
      };
    });
  }
  private async stores(keys: AccessKeys) {
    const result = await this.gateway.stores(keys).catch(() => "provider");
    if (typeof result === "string") assert(false, "live_" + result);
    assert(result.length, "live_no_store");
    return result;
  }
  async discover(
    scope: Scope,
    owner: string,
    version: number,
    keys: AccessKeys,
  ) {
    await this.options.run(scope, true, async ({ db, paused }) => {
      assert(!paused, "tenant_suspended");
      assert(((await db.binding())?.version ?? 0) === version, "stale_version");
      await db.audit("discover");
    });
    const stores = await this.stores(keys);
    const ticket = this.options.drafts.issue({
      scope,
      owner,
      version,
      kind: "setup",
      stores,
      keys,
    });
    return { ticket, stores };
  }
  async configure(
    scope: Scope,
    owner: string,
    ticket: string,
    storeId: string,
    urls: { successUrl: string; errorUrl: string; webhookSecret?: string },
  ) {
    await this.options.run(scope, true, async ({ db, paused }) => {
      assert(!paused, "tenant_suspended");
      const draft = this.options.drafts.get(ticket, scope, owner);
      assert(draft.kind === "setup", "setup_expired");
      assert(
        !urls.webhookSecret ||
          (urls.webhookSecret !== draft.keys.apiKey &&
            urls.webhookSecret !== draft.keys.apiKeyId),
        "invalid_request",
      );
      const store = draft.stores.find((s) => s.id === storeId);
      assert(store, "invalid_store");
      const binding = await db.binding();
      assert((binding?.version ?? 0) === draft.version, "stale_version");
      if (binding && binding.store.id !== store.id)
        assert(!(await db.outstanding()), "live_pending");
      await db.replace(store, draft.version + 1, {
        ...draft.keys,
        storeId,
        ...urls,
      });
      await db.audit("configure");
    });
    this.options.drafts.forget(ticket);
  }
  async verify(scope: Scope, version: number) {
    const account = await this.options.run(
      scope,
      true,
      async ({ db, paused }) => {
        assert(!paused, "tenant_suspended");
        return db.resolve(current(await db.binding(), version));
      },
    );
    const stores = await this.stores(account);
    assert(
      stores.some((s) => s.id === account.storeId),
      "invalid_store",
    );
    await this.options.run(scope, true, async ({ db, paused }) => {
      assert(!paused, "tenant_suspended");
      current(await db.binding(), version);
      await db.checked();
      await db.audit("verify");
    });
  }
  remove(scope: Scope, version: number) {
    return this.options.run(scope, true, async ({ db }) => {
      current(await db.binding(), version);
      await db.remove();
      await db.audit("remove");
    });
  }
  prepare(scope: Scope, owner: string, version: number, order: Order) {
    validateOrder(order, this.options.max, this.gateway);
    return this.options.run(scope, true, async ({ db, paused }) => {
      assert(!paused, "tenant_suspended");
      const { store } = current(await db.binding(), version);
      const ticket = this.options.drafts.issue({
        scope,
        owner,
        version,
        kind: "payment",
        store,
        order,
      });
      return { ticket, store, ...order };
    });
  }
  async confirm(scope: Scope, owner: string, ticket: string) {
    const { run, drafts } = this.options;
    const dispatch = await run(scope, true, async ({ db, now, paused }) => {
      assert(!paused, "tenant_suspended");
      if (await db.byId(ticket)) return; // A durable attempt already owns the send.
      const draft = drafts.get(ticket, scope, owner);
      assert(draft.kind === "payment", "setup_expired");
      return this.reserve(
        scope,
        { db, now, paused },
        ticket,
        draft.version,
        draft.store.id,
        draft.order,
      );
    });
    drafts.forget(ticket);
    if (dispatch) await this.send(scope, dispatch);
  }

  get capability() {
    const { id: provider, flow, currencies, minAmount } = this.gateway;
    return {
      provider,
      flow,
      currencies,
      minAmount,
      maxAmount: this.options.max,
    };
  }

  async probe(account: LiveAccount): Promise<Probe["code"]> {
    try {
      const result = await this.gateway.stores(account, 3000);
      if (typeof result === "string") {
        if (
          result === "credentials" ||
          result === "throttled" ||
          result === "disabled"
        )
          return result;
        return "unavailable";
      }
      return result.some((s) => s.id === account.storeId)
        ? "ready"
        : "mismatch";
    } catch {
      return "unavailable";
    }
  }

  async reserve(
    scope: Scope,
    { db, now, paused }: Session,
    ticket: string,
    version: number,
    storeId: string,
    order: Order,
  ) {
    assert(!paused, "tenant_suspended");
    validateOrder(order, this.options.max, this.gateway);
    const binding = current(await db.binding(), version);
    assert(binding.store.id === storeId, "stale_version");
    const { phone, method, amount, orderId, currency } = order;
    const account = await db.resolve(binding);
    const item: Collection = {
      ...scope,
      id: ticket,
      attempt: this.options.uuid(),
      storeId: account.storeId,
      version: binding.version,
      orderId,
      currency,
      amount,
      method,
      reference: "",
      status: "unknown",
      reason: "dispatch",
      createdAt: now,
      checkAfter: null,
      requestId: null,
    };
    item.reference = this.gateway.reference(identity(item), method);
    await db.add(item);
    await db.audit("collect", item.id);
    return { account, item, phone };
  }

  // Call only after the transaction that owns this order has committed.
  async send(
    scope: Scope,
    dispatch: { item: Collection; account: LiveAccount; phone?: string },
    enrollment = false,
  ) {
    const { item, account, phone } = dispatch;
    const result = await this.gateway
      .collect(account, {
        ...identity(item),
        ...(enrollment ? { enrollment: true } : {}),
        request: {
          kind: "payment",
          amount: item.amount,
          currency: item.currency,
          boundTo: scope.provider,
          capture: "auto",
          ...(phone
            ? { direct: { paymentMethod: item.method, payerPhone: phone } }
            : {}),
        },
      })
      .catch(() => ({ status: "unknown" as const }));
    await this.finish(scope, item.id, result);
  }
  async renew(
    scope: Scope,
    item: Collection,
    account: LiveAccount,
    mandate: import("../../connectors/public-api").Mandate,
  ) {
    const recurring = this.gateway.recurring;
    assert(recurring, "unsupported_subscription");
    const result = await recurring
      .renew(account, identity(item), mandate)
      .catch(() => ({ status: "unknown" as const }));
    await this.finish(scope, item.id, result);
  }
  private async apply(
    { db, now }: Session,
    item: Collection,
    outcome: LiveResult,
    reason?: string,
    retry?: number,
    token?: string,
  ) {
    const delay =
      token && outcome.status === "unknown"
        ? retryDelay(item.checkFailures ?? 0, retry ?? 60)
        : retry;
    const next = transition(item, outcome, now, reason, delay);
    if (token && !(await db.finishCheck(item.id, token, next))) return;
    if (next === item) return;
    await db.update(next);
    if (item.status !== next.status || item.reason === "dispatch")
      await db.enqueue(next);
    if (item.status !== next.status || item.reason !== next.reason)
      await db.audit(next.status, item.id);
  }
  private finish(
    scope: Scope,
    id: string,
    outcome: LiveResult,
    reason?: string,
    retry?: number,
    token?: string,
  ) {
    return this.options.run(scope, false, async (session) => {
      const item = await session.db.byId(id);
      assert(item, "not_found");
      return this.apply(session, item, outcome, reason, retry, token);
    });
  }
  async reconcile(
    scope: Scope,
    id: string,
    personal: boolean,
    requestId?: string,
  ) {
    const ready = await this.options.run(
      scope,
      personal,
      async ({ db, now, paused }) => {
        assert(!paused, "tenant_suspended");
        const binding = await db.binding();
        const item = await db.byId(id);
        assert(item, "not_found");
        if (!open(item) || (item.checkAfter && item.checkAfter > now)) return;
        assert(
          binding && !binding.revoked && item.storeId === binding.store.id,
          "credential_revoked",
        );
        const reference = item.requestId ?? requestId ?? item.lookupHint;
        assert(reference, "live_request_id");
        const token = await db.claim(item, personal);
        if (!token) return;
        const account = await db.resolve(binding);
        if (personal) await db.audit("check", id);
        return { item, account, reference, token };
      },
    );
    if (!ready) return;
    const { item, account, reference } = ready;
    const { result, reason, retry } = await this.gateway
      .check(account, identity(item), reference, item.method)
      .catch(() => ({ result: undefined, reason: "provider", retry: 60 }));
    await this.finish(
      scope,
      id,
      result ?? { status: "unknown" },
      reason,
      retry,
      ready.token,
    );
  }

  async receive(input: Webhook) {
    const scope = this.scope(input.tenant, input.provider);
    const conflict = await this.options.run(scope, false, async (session) => {
      const { db } = session;
      const binding = await db.binding();
      assert(binding?.webhook && !binding.revoked, "invalid_signature");
      const proof = this.gateway.verify(await db.resolve(binding), input);
      assert(proof !== null, "invalid_signature");
      if (!proof) return false;
      if (Array.isArray(proof)) {
        for (const notice of proof) {
          if ("kind" in notice) {
            if (notice.kind === "dispute")
              await session.disputeEvidence?.(binding.store.id, notice);
            else await session.refundEvidence?.(binding.store.id, notice);
            continue;
          }
          const item = await db.byId(notice.reference);
          if (notice.renewal && !item?.renewal) continue;
          if (item?.renewal && notice.authorization) {
            // A Standard AUTHORISATION authenticates the merchant reference and PSP reference.
            // Never use unsigned paymentLinkId for an off-session transaction.
            const signal = {
              ...notice,
              requestId: notice.authorization.reference,
            };
            const verdict = assess(item, binding.store.id, signal);
            const receipt = await db.receipt(signal, item, verdict);
            if (receipt === "new" && verdict.outcome === "scheduled")
              await this.apply(session, item, {
                status: notice.authorization.success ? "confirmed" : "declined",
                reference: signal.requestId,
              });
            continue;
          }
          if (item?.renewal && !notice.renewal) continue;
          const verdict = assess(item, binding.store.id, notice);
          const receipt = await db.receipt(notice, item, verdict);
          if (receipt === "new" && item && verdict.outcome === "scheduled")
            await db.schedule(item, notice);
        }
        return false;
      }
      const item = await db.byId(proof.operation);
      const verdict = assess(item, binding.store.id, proof);
      const receipt = await db.receipt(
        {
          eventId: proof.eventId,
          reference: proof.operation,
          amount: proof.amount,
          currency: proof.currency,
          attempt: proof.attempt,
          method: proof.paymentMethod,
        },
        item,
        verdict,
      );
      if (
        receipt === "new" &&
        verdict.outcome === "confirmed" &&
        item &&
        proof.outcome === "succeeded"
      )
        await this.apply(session, item, {
          status: "confirmed",
          reference: proof.reference,
        });
      return receipt === "conflict";
    });
    // Preserve the existing direct callback contract after durably recording discrepancies.
    assert(!conflict, "inconsistent_outcome");
  }
}
