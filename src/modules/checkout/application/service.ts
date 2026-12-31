import { assert, isRequestKey } from "../../../shared-kernel/rules";
import { publicPayment } from "../../live-collections/public-api";
import {
  state,
  select,
  options,
  validate,
  samePurchase,
  type Profile,
  type Purchase,
  type Selection,
  type Session,
} from "../domain/session";
import type { Ports, Query, Store } from "./ports";
async function summaries(s: Store, rows: Session[]) {
  const payments = await s.payments(
    rows.flatMap((row) => (row.paymentId ? [row.paymentId] : [])),
  );
  const statuses = new Map(
    payments.map((p) => [p.id, publicPayment(p).status]),
  );
  return rows.map((row) => ({
    id: row.id,
    environment: "live" as const,
    reference: row.reference,
    amount: row.amount,
    currency: row.currency,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    status: state(row, s.now),
    paymentId: row.paymentId,
    paymentStatus: row.paymentId ? (statuses.get(row.paymentId) ?? null) : null,
  }));
}
async function cancel(s: Store, id: string) {
  const row = await s.find(id);
  const status = state(row, s.now);
  assert(status !== "submitted", "checkout_submitted");
  if (status === "open") await s.cancel(id);
}
export class Checkouts {
  constructor(private readonly ports: Ports) {}
  settings() {
    return this.ports.admin(async (s) => ({
      ...(await s.profile()),
      paused: s.paused,
      available: s.available,
      returnUrl: s.returnUrl,
      mfa: await s.factor(),
      recent: await summaries(s, await s.page({ limit: 8 })),
    }));
  }
  change(
    command:
      | { action: "publish"; profile: Profile; version: number }
      | { action: "cancel"; id: string },
  ) {
    return this.ports.admin(async (s) => {
      assert(await s.factor(), "mfa_setup_required");
      if (command.action === "cancel") return cancel(s, command.id);
      const { profile, version } = command;
      validate(profile);
      assert((await s.profile()).version === version, "stale_version");
      if (profile.enabled) {
        assert(!s.paused, "tenant_suspended");
        assert(s.available, "checkout_disabled");
      }
      await s.save(version + 1, profile);
    });
  }
  async create(key: string, request: string, purchase: Purchase) {
    const { authenticate, run, link, engine } = this.ports;
    const grant = await authenticate(key, "payments");
    assert(isRequestKey(request), "idempotency_required");
    return run(grant, async (s, tx) => {
      assert(s.available, "checkout_disabled");
      const prior = await s.prior(request);
      let row = prior;
      if (row) samePurchase(row, purchase);
      else {
        const { version, profile } = await s.profile();
        assert(profile.enabled, "checkout_disabled");
        assert(
          options(profile, purchase.currency).length,
          "no_eligible_provider",
        );
        await engine.eligible(tx, grant, {
          amount: purchase.amount,
          currency: purchase.currency,
          orderId: purchase.reference,
        });
        row = await s.add(request, purchase, version, profile.minutes);
      }
      const [session] = await summaries(s, [row]);
      const url =
        session.status === "open" && row.keyId === grant.keyId
          ? link(row.id)
          : null;
      return { session: { ...session, url }, replayed: !!prior };
    });
  }
  async get(key: string, id: string) {
    const grant = await this.ports.authenticate(key, "read");
    return this.ports.run(
      grant,
      async (s) => (await summaries(s, [await s.find(id)]))[0],
    );
  }
  async list(key: string, q: Query) {
    const grant = await this.ports.authenticate(key, "read");
    return this.ports.run(grant, async (s) => {
      const rows = await s.page({ ...q, limit: q.limit + 1 });
      const data = await summaries(s, rows.slice(0, q.limit));
      return {
        data,
        nextCursor: rows.length > q.limit ? data[data.length - 1].id : null,
      };
    });
  }
  async cancel(key: string, id: string) {
    const grant = await this.ports.authenticate(key, "payments");
    return this.ports.run(grant, async (s) => {
      await cancel(s, id);
      return (await summaries(s, [await s.find(id)]))[0];
    });
  }
  async payer(token: string, consent?: Selection) {
    const { resolve, run, engine } = this.ports;
    const { grant, id } = await resolve(token, !!consent);
    async function valid(s: Store) {
      const row = await s.find(id);
      assert(
        s.available &&
          row.keyId === grant.keyId &&
          !row.cancelledAt &&
          s.now < row.expiresAt,
        "link_unavailable",
      );
      return row;
    }
    if (consent) {
      const result = await run(grant, async (s, tx) => {
        const row = await valid(s);
        const { profile } = await s.profile(row.version);
        const order = select(row, profile, consent);
        // Slash is outside the public idempotency alphabet. A changed phone or method
        // will conflict with the existing keyed intent, even on a concurrent submit.
        const reservation = await engine.reserve(
          tx,
          grant,
          "checkout/" + id,
          order,
          (payment) => s.attach(id, payment),
        );
        assert(
          reservation.fresh || reservation.id === row.paymentId,
          "inconsistent_outcome",
        );
        return reservation;
      });
      await result.dispatch?.();
    }
    return run(grant, async (s, tx) => {
      const row = await valid(s);
      const payment = row.paymentId
        ? await engine.current(tx, row.paymentId)
        : null;
      const { profile } = await s.profile(row.version);
      const { name, logo, accent, theme, locale } = profile;
      return {
        environment: "live",
        reference: row.reference,
        amount: row.amount,
        currency: row.currency,
        brand: {
          name,
          logo,
          accent,
          theme,
          locale,
          methods: options(profile, row.currency),
        },
        expiresAt: row.expiresAt.toISOString(),
        returnUrl: s.returnUrl,
        status: payment?.status ?? "open",
        paymentMethod: payment?.paymentMethod ?? null,
        nextAction: payment?.nextAction,
      };
    });
  }
}
