import {
  permit,
  type ApiLimits,
  type Machine,
} from "../../credentials/public-api";
import { assert, isRequestKey } from "../../../shared-kernel/rules";
import type { RouteSession, RunRouting } from "./route-ports";
import type { Order } from "../domain/collection";
import { publicPayment, type PaymentView } from "../domain/merchant";
import type { LiveCollections } from "./service";
import type { LiveRouting } from "./routing";

export type Page = { after?: string; limit: number; reference?: string };
export type RequestStore = {
  claim(
    idempotency: string,
    order: Order,
  ): Promise<{ id: string; fresh: boolean }>;
  get(id: string): Promise<PaymentView>;
  list(query: Page): Promise<PaymentView[]>;
};
export type PaymentSession = RouteSession & {
  requests: RequestStore;
  limits: ApiLimits;
};
type Options = {
  authenticate(key: string, scope: "read" | "payments"): Promise<Machine>;
  run<T>(grant: Machine, fn: (tx: PaymentSession) => Promise<T>): Promise<T>;
  routing: LiveRouting;
  direct: LiveCollections | undefined;
};
export class MerchantPayments {
  constructor(private readonly options: Options) {}
  async get(key: string, id: string) {
    const grant = await this.options.authenticate(key, "read");
    return this.options.run(grant, async (tx) =>
      publicPayment(await tx.requests.get(id)),
    );
  }
  async list(key: string, query: Page) {
    const grant = await this.options.authenticate(key, "read");
    return this.options.run(grant, async (tx) => {
      const rows = await tx.requests.list(query);
      const data = rows.slice(0, query.limit).map(publicPayment);
      return {
        data,
        nextCursor: rows.length > query.limit ? data[data.length - 1].id : null,
      };
    });
  }
  async create(key: string, idempotency: string, order: Order) {
    const { authenticate, run } = this.options;
    const grant = await authenticate(key, "payments");
    assert(isRequestKey(idempotency), "idempotency_required");
    const request = await run(grant, (tx) =>
      this.reserve(tx, grant, idempotency, order),
    );
    await request.dispatch?.();
    return run(grant, async (tx) => ({
      payment: await this.current(tx, request.id),
      replayed: !request.fresh,
    }));
  }
  // Action links are private to a matching write or its authorized payer session.
  async current(tx: PaymentSession, id: string) {
    const row = await tx.requests.get(id);
    if (row.provider && row.status === "pending")
      row.nextAction = (await tx.records(row.provider).byId(id))?.nextAction;
    return publicPayment(row);
  }
  async eligible(
    tx: PaymentSession,
    grant: Machine,
    order: Pick<Order, "amount" | "currency" | "orderId">,
  ) {
    permit(tx.limits, order.amount, order.currency !== "XOF");
    await tx.routes.available(order.orderId);
    if (order.currency !== "XOF") {
      await this.options.routing.checkPublished(tx, grant.tenant, order);
      return;
    }
    const direct = this.options.direct;
    assert(direct, "no_eligible_provider");
    const binding = await tx.records(direct.capability.provider).binding();
    assert(binding && !binding.revoked, "no_eligible_provider");
  }
  // The caller owns the transaction. Dispatch is deferred until commit.
  async reserve(
    tx: PaymentSession,
    grant: Machine,
    idempotency: string,
    order: Order,
    attach?: (id: string) => Promise<void>,
  ) {
    const { run, direct, routing } = this.options;
    assert(grant.scopes.includes("payments"), "forbidden");
    const { tenant } = grant;
    const guarded: RunRouting = (owner, fn) => {
      assert(tenant === owner, "forbidden");
      return run(grant, (tx) => {
        permit(tx.limits, order.amount, true);
        return fn(tx);
      });
    };
    const claim = await tx.requests.claim(idempotency, order);
    if (!claim.fresh) return { ...claim, dispatch: undefined };
    permit(tx.limits, order.amount, order.method === "hosted");
    const { id } = claim;
    await attach?.(id);
    if (order.method === "hosted") {
      const { amount, currency, orderId } = order;
      const dispatch = await routing.reservePublished(
        tx,
        tenant,
        id,
        { amount, currency, orderId },
        guarded,
      );
      return { ...claim, dispatch };
    }
    assert(direct, "no_eligible_provider");
    const scope = direct.scope(tenant, direct.capability.provider);
    const db = tx.records(scope.provider);
    const binding = await db.binding();
    assert(binding && !binding.revoked, "no_eligible_provider");
    const intent = await direct.reserve(
      scope,
      { ...tx, db },
      id,
      binding.version,
      binding.store.id,
      order,
    );
    return { ...claim, dispatch: () => direct.send(scope, intent) };
  }
}
