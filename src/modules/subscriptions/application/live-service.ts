import { assert, isRequestKey } from "../../../shared-kernel/rules";
import { permit } from "../../credentials/public-api";
import { identity, type Collection } from "../../live-collections/public-api";

import {
  automatic,
  control,
  final,
  needsPayer,
  settled,
  view,
  type Terms,
  type Agreement,
  type Change,
} from "../domain/live";
import type {
  Access,
  Session,
  Search,
  Ports,
  Preferences,
  Occurrence,
} from "./live-ports";

const admin = { kind: "admin" } as const;
const system = (tenant: string) => ({ kind: "system" as const, tenant });
const later = (tx: Session, seconds: number) =>
  new Date(tx.now.getTime() + 1000 * seconds);
type Approval = {
  action: "approve" | "cancel" | "trial" | "accept_price" | "unsubscribe";
  proposalId?: string;
  revision: number;
  consent: true;
  termsVersion: 1;
  phone?: string;
};
async function page(tx: Session, q: Search) {
  const rows = await tx.list(q);
  return {
    data: rows.slice(0, q.limit).map(view),
    nextCursor: rows.length > q.limit ? rows[q.limit - 1].id : null,
  };
}
async function detail(tx: Session, s: Agreement) {
  return {
    ...view(s),
    payments: await tx.payments(s.id),
    history: await tx.history(s.id),
  };
}
async function ready(tx: Session, s: Terms) {
  assert(!tx.paused, "tenant_suspended");
  assert(
    tx.available && (await tx.settings()).enabled,
    "subscription_disabled",
  );
  permit(tx.limits, s.amount, automatic(s));
  const b = await tx.records(s.provider).binding();
  assert(b && !b.revoked && b.webhook, "subscription_unavailable");
  return b;
}

export class LiveSubscriptions {
  constructor(private readonly ports: Ports) {}
  async grant(key: string): Promise<Access> {
    return {
      kind: "key",
      grant: await this.ports.authenticate(key, "subscriptions"),
    };
  }
  private engine(s: Terms) {
    const engine = this.ports.engine(s.provider);
    assert(
      engine && (!automatic(s) || engine.recurring),
      "subscription_unavailable",
    );
    return engine;
  }
  panel(q: Search) {
    return this.ports.run(admin, async (tx) => {
      const providers = [];
      for (const id of ["stripe", "adyen", "jeko"]) {
        const b = await tx.records(id).binding();
        if (b && !b.revoked && b.webhook && this.ports.engine(id))
          providers.push(id);
      }
      return {
        ...(await page(tx, q)),
        ...(await tx.settings()),
        providers,
        available: tx.available,
        mfa: await tx.mfa(),
        paused: tx.paused || !tx.limits.accepting,
        hostedMax: tx.limits.hostedMax,
        directMax: tx.limits.directMax,
      };
    });
  }
  configure(p: Preferences) {
    return this.ports.run(admin, async (tx) => {
      assert(await tx.mfa(), "mfa_setup_required");
      assert(
        !p.enabled || (tx.available && !tx.paused),
        "subscription_disabled",
      );
      const current = await tx.settings();
      assert(
        p.version === current.version &&
          p.destinationVersion === current.destinationVersion,
        "stale_version",
      );
      assert(!p.subscribe || !!p.destinationVersion, "invalid_request");
      await tx.saveSettings(p);
    });
  }
  list(access: Access, q: Search) {
    return this.ports.run(access, (tx) => page(tx, q));
  }
  get(access: Access, id: string) {
    return this.ports.run(access, async (tx) =>
      detail(tx, await tx.lookup(id)),
    );
  }
  async open(tx: Session, input: Terms, key: string, billed = false) {
    this.engine(input);
    const binding = await ready(tx, input);
    const prior = await tx.existing(input, key);
    const s = prior ?? (await tx.create(input, key, binding.store.id, billed));
    assert(s.store === binding.store.id, "subscription_unavailable");
    return { s, prior };
  }
  create(access: Access, input: Terms, key: string) {
    assert(isRequestKey(key), "idempotency_required");
    return this.ports.run(access, async (tx) => {
      if (access.kind === "admin") assert(await tx.mfa(), "mfa_setup_required");
      const { s, prior } = await this.open(tx, input, key);
      return {
        subscription: {
          ...view(s),
          url:
            s.status === "pending" && s.expiresAt > tx.now
              ? this.ports.link(s.id)
              : null,
        },
        replayed: !!prior,
      };
    });
  }
  change(access: Access, id: string, c: Change, key: string) {
    assert(isRequestKey(key), "idempotency_required");
    return this.ports.run(access, async (tx) => {
      if (access.kind === "admin") assert(await tx.mfa(), "mfa_setup_required");
      const s = await tx.lookup(id);
      if (await tx.seen(id, key, c))
        return { subscription: await detail(tx, s), replayed: true };
      const next = control(s, c, tx.now);
      if (c.action === "resume") {
        const b = await ready(tx, s);
        assert(s.store === b.store.id, "subscription_unavailable");
      }
      return {
        subscription: await detail(
          tx,
          await tx.save(next, c.action, next.nextDue),
        ),
        replayed: false,
      };
    });
  }
  // A management URL can also stop a subscription. Reissuing it requires a fresh manager confirmation.
  recover(id: string) {
    return this.ports.run(admin, async (tx) => {
      assert(await tx.mfa(), "mfa_setup_required");
      const s = await tx.lookup(id);
      assert(
        !final(s) && !(!s.paid && needsPayer(s) && s.expiresAt <= tx.now),
        "link_unavailable",
      );
      await tx.auditLink(s);
      return { ...view(s), url: this.ports.link(s.id) };
    });
  }
  private async reserve(
    tx: Session,
    s: Agreement,
    kind: Occurrence,
    phone?: string,
  ) {
    const engine = this.engine(s),
      amount = await tx.billing.amount(s),
      account = await ready(tx, { ...s, amount });
    assert(account.store.id === s.store, "subscription_unavailable");
    if (!s.paid) assert(await tx.issuer(s), "link_unavailable");
    const order = {
      amount,
      currency: s.currency,
      orderId: "sub-" + s.id + "-" + s.revision,
      method: s.method,
      phone,
    };
    const mandate = kind === "renewal" ? await tx.mandate(s) : undefined;
    assert(kind !== "renewal" || mandate, "subscription_unavailable");
    const id = await tx.claim(s, order),
      scope = { tenant: s.tenant, provider: s.provider };
    const dispatch = await engine.reserve(
      scope,
      { db: tx.records(s.provider, s), now: tx.now, paused: tx.paused },
      id,
      account.version,
      s.store,
      order,
    );
    await tx.occurrence(s, id, kind);
    await tx.save(
      {
        ...s,
        status: "processing",
        anchor: kind === "enrollment" || !s.anchor ? tx.now : s.anchor,
        paymentId: id,
        reason: null,
      },
      kind,
      later(tx, 3),
      kind === "enrollment" ? null : undefined,
    );
    return { engine, scope, dispatch, kind, mandate };
  }
  private async send(job: Awaited<ReturnType<LiveSubscriptions["reserve"]>>) {
    const { engine, scope, dispatch, kind, mandate } = job;
    if (mandate)
      await engine.renew(scope, dispatch.item, dispatch.account, mandate);
    else await engine.send(scope, dispatch, kind === "enrollment");
  }
  async payer(token: string, c?: Approval) {
    const { tenant, id } = await this.ports.resolve(token, !!c);
    const access = system(tenant);
    if (c) {
      const job = await this.ports.run(access, async (tx) => {
        const s = await tx.lookup(id);
        if (c.action === "unsubscribe") {
          assert(!c.proposalId && !c.phone, "invalid_request");
          await tx.billing.stopReminders(s);
          return;
        }
        if (c.action === "cancel") {
          if (s.status === "cancelled") return;
          const cancelled = control(
            s,
            { action: "cancel", consent: true, revision: c.revision },
            tx.now,
          );
          await tx.save(cancelled, "payer_cancel", null);
          return;
        }
        // A repeated consent can read the existing attempt but cannot reserve another one.
        if (
          c.action === "approve" &&
          s.status === "processing" &&
          s.revision === c.revision + 1
        )
          return;
        assert(s.revision === c.revision, "stale_version");
        if (c.action === "accept_price") {
          assert(c.proposalId && !c.phone, "invalid_request");
          const amount = await tx.billing.accepted(s, c.proposalId);
          const b = await ready(tx, {
            ...s,
            amount: await tx.billing.amount({ ...s, amount }),
          });
          assert(b.store.id === s.store, "subscription_unavailable");
          await tx.save({ ...s, amount }, "plan_changed", s.nextDue);
          return;
        }
        assert(!c.proposalId, "invalid_request");
        assert(
          needsPayer(s) && (s.paid > 0 || tx.now < s.expiresAt),
          "invalid_subscription_state",
        );
        const days = s.status === "pending" ? await tx.billing.trialDays(s) : 0;
        if (days || c.action === "trial") {
          assert(c.action === "trial" && days > 0 && !c.phone, "invalid_trial");
          assert(
            (await tx.issuer(s)) && (await tx.billing.enabled(s)),
            "link_unavailable",
          );
          const b = await ready(tx, s);
          assert(b.store.id === s.store, "subscription_unavailable");
          const until = later(tx, days * 86400);
          await tx.save(
            {
              ...s,
              status: "active",
              nextDue: until,
              expiresAt: new Date(+until + 31 * 86400000),
            },
            "trial",
            until,
          );
          return;
        }
        assert(
          automatic(s) ? c.phone === undefined : !!c.phone,
          "invalid_phone",
        );
        return this.reserve(
          tx,
          s,
          automatic(s) && s.cycles !== 1 ? "enrollment" : "approval",
          c.phone,
        );
      });
      if (job) {
        await this.send(job);
        await this.advance(tenant, id, true);
      }
    }
    return this.ports.run(access, async (tx) => {
      const s = await tx.lookup(id);
      const payment = s.paymentId
        ? await tx.records(s.provider).byId(s.paymentId)
        : undefined;
      const status =
        !s.paid && needsPayer(s) && tx.now >= s.expiresAt
          ? ("expired" as const)
          : s.status;
      return {
        ...view(s),
        status,
        merchant: await tx.name(),
        billing: await tx.billing.payer(s),
        termsVersion: 1 as const,
        canPay:
          needsPayer(s) &&
          status !== "expired" &&
          (await tx.billing.enabled(s)) &&
          tx.available &&
          !tx.paused &&
          tx.limits.accepting &&
          (await tx.settings()).enabled &&
          (!!s.paid || (await tx.issuer(s))),
        nextAction:
          s.status === "processing" && payment?.status === "pending"
            ? (payment.nextAction ?? null)
            : null,
      };
    });
  }
  private async watch(tx: Session, s: Agreement, p: Collection) {
    if (p.status === "declined" || p.status === "rejected") {
      await tx.save(
        { ...s, status: "past_due", reason: "payment_failed", nextDue: null },
        "failed",
        s.paid ? null : s.expiresAt,
        null,
      );
      return;
    }
    if (p.status !== "confirmed") {
      const stale =
        tx.now.getTime() - p.createdAt.getTime() >
        (p.status === "unknown" ? 120000 : 3600000);
      if (stale && s.status !== "review")
        await tx.save(
          { ...s, status: "review", reason: "payment_unverified" },
          "review",
          later(tx, 60),
        );
      else await tx.wake(s, later(tx, stale ? 60 : 5));
      return;
    }
    const engine = this.engine(s);
    if (!automatic(s) || s.cycles === 1 || p.renewal) {
      const next = settled(s, tx.now);
      await tx.save(next, "paid", next.nextDue);
      return;
    }
    const db = tx.records(s.provider),
      binding = await db.binding();
    if (
      !binding ||
      binding.revoked ||
      binding.store.id !== s.store ||
      !p.requestId
    ) {
      await tx.wake(s, later(tx, 120));
      return;
    }
    await tx.wake(s, later(tx, 60));
    return {
      engine,
      payment: p,
      revision: s.revision,
      account: await db.resolve(binding),
      version: binding.version,
      request: p.requestId,
    };
  }
  private async advance(tenant: string, id: string, immediate = false) {
    const access = system(tenant);
    const action = await this.ports.run(access, async (tx) => {
      const s = await tx.lookup(id);
      if (tx.paused || final(s)) return;
      if (!s.paid && needsPayer(s) && s.expiresAt <= tx.now) {
        await tx.save({ ...s, status: "expired" }, "expired", null);
        return;
      }
      if (
        s.status === "active" &&
        s.nextDue &&
        s.nextDue <= tx.now &&
        !immediate
      ) {
        if (
          !s.paid ||
          !automatic(s) ||
          tx.now.getTime() - s.nextDue.getTime() > 86400000
        ) {
          await tx.save(
            { ...s, status: "due" },
            "due",
            s.paid ? null : s.expiresAt,
          );
          return;
        }
        return { job: await this.reserve(tx, s, "renewal") };
      }
      if (["processing", "review"].includes(s.status) && s.paymentId) {
        const p = await tx.records(s.provider).byId(s.paymentId);
        assert(p && p.storeId === s.store, "subscription_unavailable");
        const read = await this.watch(tx, s, p);
        if (read) return { read };
      }
      return;
    });
    if (action?.job) {
      await this.send(action.job);
      await this.advance(tenant, id, true);
      return;
    }
    if (!action?.read) return;
    const { payment, engine, account, request, revision, version } =
      action.read;
    // PSP reads run outside the tenant transaction. Cancellation and credential changes win.
    const token = await engine.recurring
      ?.mandate(account, identity(payment), request)
      .catch(() => undefined);
    await this.ports.run(access, async (tx) => {
      const s = await tx.lookup(id);
      if (s.revision !== revision || tx.paused) return;
      const binding = await tx.records(s.provider).binding();
      if (
        !binding ||
        binding.version !== version ||
        binding.revoked ||
        binding.store.id !== s.store
      )
        return;
      if (!token) {
        if (s.reason !== "mandate_unverified")
          await tx.save(
            { ...s, status: "review", reason: "mandate_unverified" },
            "review",
            later(tx, 60),
          );
        return;
      }
      const next = settled(s, tx.now);
      await tx.save(next, "mandate_verified", next.nextDue, token);
    });
  }
  async poll() {
    await Promise.all(
      (await this.ports.due()).map(async ({ tenant, id }) => {
        try {
          await this.advance(tenant, id);
        } catch (e) {
          // Back off a broken binding or exhausted quota without starving unrelated merchants.
          await this.ports.run(system(tenant), async (tx) => {
            const s = await tx.lookup(id);
            if (final(s)) return;
            if (s.status === "active" && s.nextDue && s.nextDue <= tx.now) {
              const quota =
                e instanceof Error && e.message === "quota_exhausted";
              await tx.save(
                {
                  ...s,
                  status: "paused",
                  nextDue: null,
                  reason: quota ? "quota_exhausted" : "collection_paused",
                },
                "suspended",
                null,
              );
            } else if (["processing", "review"].includes(s.status))
              await tx.wake(s, later(tx, 120));
          });
        }
      }),
    );
  }
}
