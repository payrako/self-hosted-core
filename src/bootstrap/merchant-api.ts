import {
  capturedCollections,
  targets,
} from "../modules/refunds/infrastructure/targets";
import {
  MerchantReconciliation,
  reviewReturns,
} from "../modules/settlements/application/returns";
import { returnRead } from "../modules/settlements/infrastructure/returns";
import { loadLines } from "../modules/settlements/infrastructure/postgres";
import { Billing } from "../modules/billing/application/service";
import type { Store } from "../modules/billing/application/ports";
import { BillingCycle } from "../modules/billing/application/cycles";
import { billingStore } from "../modules/billing/infrastructure/store";
import { renderInvoice } from "../modules/billing/infrastructure/invoice-pdf";
import { reminderWorker } from "../modules/billing/infrastructure/reminders";
import { nextDate } from "../modules/subscriptions/domain/live";
import type {
  Access,
  Session,
} from "../modules/subscriptions/application/live-ports";
import type { Registry } from "../modules/notifications/public-api";
import { permit } from "../modules/credentials/public-api";
import { LiveSubscriptions } from "../modules/subscriptions/application/live-service";
import {
  subscriptionStore,
  due as subscriptionsDue,
} from "../modules/subscriptions/infrastructure/live-store";
import { ledger } from "../modules/live-collections/infrastructure/postgres";
import type { Sealer } from "../modules/credentials/public-api";
import { links } from "../modules/checkout/infrastructure/links";
import { randomUUID } from "node:crypto";
import { LiveDisputes } from "../modules/disputes/application/live-service";
import type { Ports as DisputePorts } from "../modules/disputes/application/live-ports";
import { disputeStore } from "../modules/disputes/infrastructure/live-store";
import { due as disputesDue } from "../modules/disputes/infrastructure/inbox";
import { LiveRefunds } from "../modules/refunds/application/service";
import type { Ports as RefundPorts } from "../modules/refunds/application/ports";
import {
  refundStore,
  dueRefunds,
} from "../modules/refunds/infrastructure/store";
import { pool } from "../platform/postgres";
import { checkout, checkoutConfig } from "./checkout";
import type { Machine } from "../modules/credentials/public-api";
import type { PaymentSession } from "../modules/live-collections/public-api";
import { z } from "zod";
import { assert } from "../shared-kernel/rules";
import { transaction, type DB } from "../platform/postgres";
import { LiveKeys } from "../modules/credentials/public-api";
import {
  readLimits,
  saveLimits,
} from "../modules/credentials/infrastructure/limits";
import { keyRecords } from "../modules/credentials/infrastructure/postgres";
import {
  liveDigest,
  machine,
  mint,
} from "../modules/credentials/infrastructure/keys";
import { limit } from "../modules/identity/infrastructure/postgres";
import {
  MerchantPayments,
  type LiveCollections,
  type LiveRouting,
  type MerchantSession,
} from "../modules/live-collections/public-api";
import {
  requests,
  usedToday,
} from "../modules/live-collections/infrastructure/merchant";
import { routeStore } from "../modules/live-collections/infrastructure/routes";
import { manager } from "../modules/organizations/public-api";
import { membership } from "../modules/organizations/infrastructure/teams";
import { managerSession } from "./access";

type Admission = {
  collections?: (id: string) => boolean;
  enabled: (id: string) => boolean;
  dailyLimit: number;
  billing?: (tenant: string) => boolean;
  subscriptions?: (tenant: string) => boolean;
  disputes?: (tenant: string) => boolean;
  refunds?: (tenant: string) => boolean;
  refundLimit?: number;
  intentKey: string;
  checkout?: ReturnType<typeof checkoutConfig>;
};
export function admission(): Admission {
  const authorized = (value: string | undefined) =>
    new Set(
      (value ?? "")
        .split(",")
        .map((v) => v.trim())
        .filter(Boolean)
        .map((v) => z.uuid().parse(v)),
    );
  // Self-hosted private consoles retain legacy access unless an approval list is configured.
  const approvals = authorized(process.env.PAYRAKO_COLLECTION_MERCHANTS);
  const unrestricted =
    process.env.PAYRAKO_PUBLIC !== "1" &&
    process.env.PAYRAKO_COLLECTION_MERCHANTS === undefined;
  const collections = (id: string) => unrestricted || approvals.has(id);
  const tenants = authorized(process.env.PAYRAKO_API_MERCHANTS);
  const refunds = authorized(process.env.PAYRAKO_REFUND_MERCHANTS);
  const billing = authorized(process.env.PAYRAKO_BILLING_MERCHANTS);
  const subscriptions = authorized(process.env.PAYRAKO_SUBSCRIPTION_MERCHANTS);
  const disputes = authorized(process.env.PAYRAKO_DISPUTE_MERCHANTS);
  const refundLimit = z.coerce
    .number()
    .int()
    .min(1)
    .max(100000)
    .parse(process.env.PAYRAKO_REFUND_DAILY_LIMIT ?? 100);
  const dailyLimit = z.coerce
    .number()
    .int()
    .min(1)
    .max(1000000)
    .parse(process.env.PAYRAKO_API_DAILY_LIMIT ?? 100);
  const intentKey = process.env.PAYRAKO_API_INTENT_KEY ?? "";
  if (tenants.size)
    assert(
      /^[a-f0-9]{64}$/.test(intentKey) &&
        intentKey !== process.env.CHECKOUT_KEY,
      "invalid_live_config",
    );
  return {
    collections,
    enabled: (id: string) => collections(id) && tenants.has(id),
    refunds: (id) => collections(id) && refunds.has(id),
    billing: (id) => collections(id) && billing.has(id),
    subscriptions: (id) => collections(id) && subscriptions.has(id),
    disputes: (id) => collections(id) && disputes.has(id),
    refundLimit,
    dailyLimit,
    intentKey,
    checkout: checkoutConfig(intentKey),
  };
}
type Transact = <T>(
  tenant: string,
  personal: boolean,
  fn: (tx: MerchantSession, db: DB, actor: string | null) => Promise<T>,
  apiKeyId?: string,
) => Promise<T>;
export function merchantApi(
  transact: Transact,
  policy: ReturnType<typeof admission>,
  routing: LiveRouting,
  direct: LiveCollections | undefined,
  directMax: number,
  hostedMax: number,
  gateway: RefundPorts["gateway"],
  disputeGateway: DisputePorts["gateway"],
  vault: Sealer,
  catalog: ReadonlyMap<string, LiveCollections>,
  registry: Registry,
) {
  const { enabled, dailyLimit } = policy;
  const requestsPerMinute = 120;
  const caps = { dailyLimit, directMax, hostedMax };
  const liveKeys = new LiveKeys(
    (fn) => {
      const { tenant, person } = managerSession();
      return transact(tenant, true, async ({ paused, now }, db) => {
        const {
          rows: [profile],
        } = await db.query(
          "SELECT factor IS NOT NULL AS mfa FROM people WHERE id=$1 FOR SHARE",
          [person],
        );
        return fn({
          records: keyRecords(db, { tenant, person }, "live"),
          paused,
          now,
          enabled: enabled(tenant),
          refunds: !!policy.refunds?.(tenant),
          billing: !!policy.billing?.(tenant),
          subscriptions: !!policy.subscriptions?.(tenant),
          disputes: !!policy.disputes?.(tenant),
          mfa: profile.mfa,
          limits: await readLimits(db, tenant, caps),
          save: (next) => saveLimits(db, tenant, person, next),
          usedToday: () => usedToday(db, tenant),
        });
      });
    },
    () => mint("live"),
    { dailyLimit, requestsPerMinute, directMax, hostedMax },
  );
  async function authenticate(
    key: string,
    scope:
      | "read"
      | "reconciliation"
      | "payments"
      | "refunds"
      | "disputes"
      | "subscriptions"
      | "billing",
  ) {
    const digest = liveDigest(key);
    const grant = await transaction((db) => machine(db, digest, false, "live"));
    assert(enabled(grant.tenant), "merchant_api_disabled");
    await limit("live-api:" + grant.tenant, requestsPerMinute, 60);
    assert(grant.scopes.includes(scope), "forbidden");
    return grant;
  }
  function run<T>(
    grant: Machine,
    fn: (tx: PaymentSession, db: DB) => Promise<T>,
  ) {
    const { tenant, keyId, digest } = grant;
    return transact(
      tenant,
      false,
      async (tx, db) => {
        const current = await machine(db, digest, true, "live");
        assert(
          enabled(tenant) &&
            current.tenant === tenant &&
            current.keyId === keyId &&
            current.scopes.join() === grant.scopes.join(),
          "forbidden",
        );
        const limits = await readLimits(db, tenant, caps);
        return fn(
          {
            ...tx,
            limits,
            routes: routeStore(db, tenant, null, keyId),
            requests: requests(
              db,
              tenant,
              keyId,
              limits.dailyLimit,
              policy.intentKey,
            ),
          },
          db,
        );
      },
      keyId,
    );
  }
  const payments = new MerchantPayments({ routing, direct, authenticate, run });
  const checkouts = checkout(
    {
      enabled,
      authenticate,
      run,
      engine: payments,
      admin: (tenant, fn) => transact(tenant, true, fn),
    },
    policy.checkout ?? checkoutConfig(policy.intentKey),
  );
  const refundOptions = (tenant: string) => ({
    tenant,
    available: !!policy.refunds?.(tenant),
    daily: policy.refundLimit ?? 100,
  });
  const refunds = new LiveRefunds({
    authenticate,
    gateway,
    due: async () =>
      (await pool.query<{ tenant: string; id: string }>(dueRefunds)).rows,
    run(scope, fn) {
      const tenant =
        scope.kind === "admin"
          ? managerSession().tenant
          : scope.kind === "key"
            ? scope.grant.tenant
            : scope.tenant;
      const options = refundOptions(tenant);
      if (scope.kind === "key")
        return run(scope.grant, (tx, db) =>
          fn(
            refundStore(db, tx, {
              ...options,
              actor: null,
              keyId: scope.grant.keyId,
            }),
          ),
        );
      return transact(tenant, scope.kind === "admin", (tx, db, actor) =>
        fn(refundStore(db, tx, { ...options, actor })),
      );
    },
  });
  const disputes = new LiveDisputes({
    authenticate,
    gateway: disputeGateway,
    due: async () => (await pool.query(disputesDue)).rows,
    run(scope, fn) {
      const tenant =
        scope.kind === "admin"
          ? managerSession().tenant
          : scope.kind === "key"
            ? scope.grant.tenant
            : scope.tenant;
      const options = { tenant, available: !!policy.disputes?.(tenant) };
      if (scope.kind === "key")
        return run(scope.grant, (tx, db) =>
          fn(
            disputeStore(db, tx, {
              ...options,
              actor: null,
              keyId: scope.grant.keyId,
            }),
          ),
        );
      return transact(tenant, scope.kind === "admin", (tx, db, actor) =>
        fn(disputeStore(db, tx, { ...options, actor })),
      );
    },
  });
  const config = policy.checkout ?? checkoutConfig(policy.intentKey);
  const signed = links(config.origin, config.secret, "subscription");
  async function resolve(token: string, write: boolean) {
    const id = signed.verify(token);
    await limit(
      "subscription:" + id + (write ? ":write" : ":read"),
      write ? 8 : 60,
      60,
    );
    const row = (
      await pool.query("SELECT tenant FROM live_subscriptions WHERE id=$1", [
        id,
      ])
    ).rows[0];
    assert(row, "link_unavailable");
    return { id, tenant: row.tenant };
  }
  async function scheduleRun<T>(
    scope: Access,
    fn: (session: Session, db: Store, cycle: BillingCycle) => Promise<T>,
  ) {
    const tenant =
      scope.kind === "admin"
        ? managerSession().tenant
        : scope.kind === "key"
          ? scope.grant.tenant
          : scope.tenant;
    const access = async (
      tx: MerchantSession,
      db: DB,
      actor: string | null,
      keyId?: string,
    ) => {
      const limits = await readLimits(db, tenant, caps);
      const dbBilling = billingStore(db, {
        refunds: refunds.execution.forCredits(
          refundStore(db, tx, { ...refundOptions(tenant), actor, keyId }),
        ),
        calendar: nextDate,
        capturedCollections,
        async verified(id, prorate) {
          const p = await targets(db, tenant, !!keyId).target(id);
          return (
            p.status === "confirmed" &&
            !p.disputed &&
            !p.reserved &&
            !p.refunded &&
            !p.reported &&
            (!prorate || p.provider !== "adyen" || !!p.captured)
          );
        },
        tenant,
        actor,
        keyId,
        now: tx.now,
        vault,
        secret: config.secret,
        available:
          !!config.origin &&
          !!config.secret &&
          !!policy.billing?.(tenant) &&
          vault.available(),
        paused: tx.paused,
      });
      const billing = new BillingCycle(dbBilling, nextDate);
      return fn(
        subscriptionStore(db, tx, {
          billing,
          tenant,
          actor,
          keyId,
          limits,
          vault,
          available:
            !!config.origin &&
            !!config.secret &&
            !!policy.subscriptions?.(tenant),
          records: (s) => ({
            ...tx.records(s.provider),
            ...ledger(
              db,
              vault,
              { tenant, provider: s.provider },
              s.actor,
              s.keyId ?? undefined,
            ),
          }),
          async isManager(person) {
            try {
              return manager(await membership(db, person, tenant, true));
            } catch (e) {
              if (e instanceof Error && e.message === "forbidden") return false;
              throw e;
            }
          },
          async claim(issuer, order) {
            if (!issuer) {
              assert(
                (await usedToday(db, tenant)) < limits.dailyLimit,
                "quota_exhausted",
              );
              return randomUUID();
            }
            assert(enabled(tenant), "merchant_api_disabled");
            const req = await requests(
              db,
              tenant,
              issuer,
              limits.dailyLimit,
              policy.intentKey,
            ).claim("subscription:" + randomUUID(), order);
            assert(req.fresh, "idempotency_conflict");
            return req.id;
          },
        }),
        dbBilling,
        billing,
      );
    };
    if (scope.kind === "key")
      return run(scope.grant, (tx, db) =>
        access(tx, db, null, scope.grant.keyId),
      );
    return transact(tenant, scope.kind === "admin", access);
  }
  const subscriptions = new LiveSubscriptions({
    authenticate,
    engine: (id) => catalog.get(id),
    link: signed.link,
    due: async () => (await pool.query(subscriptionsDue)).rows,
    resolve,
    run: scheduleRun,
  });
  const billing = new Billing({
    authenticate,
    resolve,
    link: signed.link,
    render: renderInvoice,
    uuid: randomUUID,
    poll: reminderWorker(
      vault,
      registry,
      (tenant) => !!policy.billing?.(tenant),
    ),
    run: (scope, fn) =>
      scheduleRun(scope, (tx, db, cycle) =>
        fn({
          db,
          mfa: tx.mfa,
          lookup: tx.lookup,
          issue: (s) => cycle.issue(s),
          async repriceDue(schedule, close) {
            const s = await tx.lookup(schedule.id);
            assert(s.revision === schedule.revision, "stale_version");
            // A payer must see the updated balance before approving it.
            await tx.save(
              close ? { ...s, status: "cancelled", nextDue: null } : s,
              "invoice_credited",
              close || s.paid ? null : s.expiresAt,
            );
          },
          providers: async () => {
            const results = [];
            if (
              tx.available &&
              !tx.paused &&
              tx.limits.accepting &&
              (await tx.settings()).enabled
            ) {
              for (const [provider, engine] of catalog) {
                const b = await tx.records(provider).binding();
                if (
                  b &&
                  !b.revoked &&
                  b.webhook &&
                  (engine.recurring || provider === "jeko")
                )
                  results.push(provider);
              }
            }
            return results;
          },
          checkLimit: (amount, hosted) => permit(tx.limits, amount, hosted),
          async validate(s, amount) {
            assert(
              tx.available && (await tx.settings()).enabled,
              "subscription_disabled",
            );
            permit(tx.limits, amount, s.method === "hosted");
          },
          async enroll({ reference, method, provider, cycles }, plan, key) {
            const once = plan.cadence === "once";
            return (
              await subscriptions.open(
                tx,
                {
                  reference,
                  method,
                  provider,
                  cycles: once ? 1 : cycles,
                  cadence: plan.cadence === "once" ? "month" : plan.cadence,
                  currency: plan.currency,
                  amount: plan.amount,
                },
                key,
                true,
              )
            ).s;
          },
        }),
      ),
  });
  return {
    reconciliations: new MerchantReconciliation(async (secret, query) => {
      const grant = await authenticate(secret, "reconciliation");
      const { tenant } = grant;
      return run(grant, (_, db) =>
        reviewReturns(
          returnRead(db, tenant, true, (ids) => loadLines(db, tenant, ids)),
          query,
        ),
      );
    }),
    liveKeys,
    payments,
    checkouts,
    refunds,
    disputes,
    subscriptions,
    billing,
  };
}
