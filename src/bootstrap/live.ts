import "reflect-metadata";
import { ProductionController } from "../modules/reporting/presentation/production";
import {
  ProductionReporting,
  type OperationFilter,
} from "../modules/reporting/application/production";
import {
  productionOverview,
  productionOperations,
} from "../modules/reporting/infrastructure/production";
import { Billing } from "../modules/billing/application/service";
import {
  BillingController,
  BillingAdminController,
  InvoiceController,
} from "../modules/billing/presentation/controller";
import { LiveSubscriptions } from "../modules/subscriptions/application/live-service";
import {
  SubscriptionController,
  SubscriptionAdminController,
  SubscriptionPayerController,
} from "../modules/subscriptions/presentation/live-controller";
import { LiveDisputes } from "../modules/disputes/application/live-service";
import {
  DisputeController,
  DisputeAdminController,
} from "../modules/disputes/presentation/live-controller";
import { receive as disputeEvidence } from "../modules/disputes/infrastructure/inbox";
import { LiveRefunds } from "../modules/refunds/application/service";
import {
  RefundController,
  RefundAdminController,
} from "../modules/refunds/presentation/controller";
import { evidence as refundEvidence } from "../modules/refunds/infrastructure/history";
import { Checkouts } from "../modules/checkout/public-api";
import {
  CheckoutController,
  CheckoutAdminController,
  PayerController,
} from "../modules/checkout/presentation/controller";
import { merchantApi, admission } from "./merchant-api";
import { LiveKeys } from "../modules/credentials/public-api";
import { LiveKeyController } from "../modules/credentials/presentation/live-keys";
import { MerchantPayments } from "../modules/live-collections/public-api";
import { MerchantPaymentController } from "../modules/live-collections/presentation/merchant";
import type { NestExpressApplication } from "@nestjs/platform-express";
import {
  Notifications,
  Receipts,
  type Registry,
} from "../modules/notifications/public-api";
import { ReceiptController } from "../modules/notifications/presentation/receipts";
import {
  receiveReports,
  publicOrigin,
} from "../modules/notifications/infrastructure/receipts";
import { NotificationController } from "../modules/notifications/presentation/controller";
import { senders } from "../modules/notifications/infrastructure/providers";
import {
  publish,
  queue as notificationQueue,
  cleanNotices,
} from "../modules/notifications/infrastructure/outbox";
import {
  store as notificationStore,
  newCode,
} from "../modules/notifications/infrastructure/store";
import { Discrepancies } from "../modules/discrepancies/public-api";
import { CaseController } from "../modules/discrepancies/presentation/controller";
import {
  runtime as caseRuntime,
  discover as discoverMerchants,
} from "../modules/discrepancies/infrastructure/runtime";
import {
  alertQueue,
  disconnectAlerts,
} from "../modules/discrepancies/infrastructure/alerts";
import { reviewPayouts } from "../modules/settlements/infrastructure/read";
import { loadLines } from "../modules/settlements/infrastructure/postgres";
import { Managers } from "../transport/http/managers";
import {
  StatementSync,
  type ReadSource,
} from "../modules/statement-sync/public-api";
import { SourceController } from "../modules/statement-sync/presentation/controller";
import {
  configure,
  readers,
} from "../modules/statement-sync/infrastructure/readers";
import { catalog as sourceCatalog } from "../modules/statement-sync/infrastructure/catalog";
import { queue as sourceQueue } from "../modules/statement-sync/infrastructure/queue";
import { synchronize } from "../modules/settlements/infrastructure/synchronize";
import { manager } from "../modules/organizations/public-api";
import { membership } from "../modules/organizations/infrastructure/teams";
import { SettlementController } from "../modules/settlements/presentation/controller";
import { MerchantReconciliation } from "../modules/settlements/application/returns";
import { Settlements } from "../modules/settlements/public-api";
import {
  parseStatement,
  fingerprint,
} from "../modules/settlements/infrastructure/statements";
import { settlementStore } from "../modules/settlements/infrastructure/postgres";
import {
  LiveNotifications,
  type LiveReceiver,
} from "../modules/webhooks/public-api";
import { liveReceiver } from "../modules/webhooks/infrastructure/live-http";
import { liveQueue } from "../modules/webhooks/infrastructure/live-queue";
import { monitorStore } from "../modules/live-collections/infrastructure/monitor";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { Module } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import type { Request, Response, NextFunction } from "express";
import { pool, lock, transaction, type DB } from "../platform/postgres";
import { assert } from "../shared-kernel/rules";
import { Errors } from "../transport/http/errors";
import {
  managerSession,
  confirmManager,
  personalSession,
  recheck,
} from "./access";
import { limit } from "../modules/identity/infrastructure/postgres";
import { accountStore } from "../modules/merchants/infrastructure/postgres";
import { keyring } from "../modules/credentials/infrastructure/envelope";
import { liveVault } from "../modules/credentials/infrastructure/live";
import {
  LiveCollections,
  LiveRouting,
  LiveMonitor,
  type MerchantSession,
  type Run,
} from "../modules/live-collections/public-api";
import { routeStore } from "../modules/live-collections/infrastructure/routes";
import { Reviews } from "../modules/live-collections/infrastructure/drafts";
import {
  ledger,
  clearActions,
  dueQuery,
} from "../modules/live-collections/infrastructure/postgres";
import {
  LiveServices,
  LiveController,
} from "../modules/live-collections/presentation/controller";
import { liveStripe } from "../modules/connectors/infrastructure/live-stripe";
import { liveAdyen } from "../modules/connectors/infrastructure/live-adyen";
import { liveJeko } from "../psp/jeko/live";
import type { LiveConnector } from "../modules/connectors/public-api";

export function liveRuntime(
  adapters: LiveConnector | LiveConnector[],
  keys: string,
  max = 1000,
  hostedMax = 1000,
  receiver: LiveReceiver = liveReceiver(),
  read: ReadSource = readers(),
  registry: Registry = senders(),
  code: () => string = newCode,
  alertOrigin = process.env.PAYRAKO_ALERT_ORIGIN ?? "",
  policy = admission(),
) {
  const origin = publicOrigin(alertOrigin);
  const vault = keyring(keys, "live");
  assert(
    vault.active && Number.isSafeInteger(max) && max >= 1 && max <= 10000000,
    "invalid_live_config",
  );
  assert(
    Number.isSafeInteger(hostedMax) && hostedMax >= 50 && hostedMax <= 10000000,
    "invalid_live_config",
  );
  const transact = <T>(
    tenant: string,
    personal: boolean,
    fn: (tx: MerchantSession, db: DB, actor: string | null) => Promise<T>,
    apiKeyId?: string,
  ) =>
    transaction(async (db) => {
      let actor: string | null = null;
      if (personal) {
        const current = managerSession();
        assert(current.tenant === tenant, "forbidden");
        await recheck(db);
        actor = current.person;
      }
      await lock(db, "live:" + tenant);
      const paused = (await accountStore(db).settings(tenant)).suspended;
      const {
        rows: [{ now }],
      } = await db.query("SELECT clock_timestamp() AS now");
      const records = (provider: string) => {
        const scope = { tenant, provider };
        const secrets = liveVault(db, vault, scope, actor);
        return {
          ...ledger(db, vault, scope, actor, apiKeyId),
          ...secrets,
          async remove() {
            await secrets.remove();
            await clearActions(db, scope);
          },
        };
      };
      return fn({ paused, now, records }, db, actor);
    });
  const run: Run = (scope, personal, fn) =>
    transact(scope.tenant, personal, (tx, db) =>
      fn({
        now: tx.now,
        paused: tx.paused,
        db: tx.records(scope.provider),
        disputeEvidence: (store, proof) =>
          disputeEvidence(db, scope.tenant, scope.provider, store, proof),
        refundEvidence: (store, proof) =>
          refundEvidence(db, scope.tenant, scope.provider, store, proof),
      }),
    );
  const catalog = new Map<string, LiveCollections>();
  const disputeGateways = new Map<
    string,
    NonNullable<LiveConnector["disputes"]>
  >();
  const refundGateways = new Map<
    string,
    NonNullable<LiveConnector["refunds"]>
  >();
  const drafts = new Reviews(vault);
  for (const gateway of Array.isArray(adapters) ? adapters : [adapters]) {
    assert(
      !["routing", "monitor", "settlements"].includes(gateway.id) &&
        !catalog.has(gateway.id),
      "invalid_live_config",
    );
    if (gateway.disputes) disputeGateways.set(gateway.id, gateway.disputes);
    if (gateway.refunds) refundGateways.set(gateway.id, gateway.refunds);
    catalog.set(
      gateway.id,
      new LiveCollections({
        gateway,
        run,
        max: gateway.flow === "direct" ? max : hostedMax,
        drafts,
        uuid: randomUUID,
      }),
    );
  }
  const services: LiveServices = {
    requireApproval(tenant) {
      assert(policy.collections?.(tenant) ?? true, "forbidden");
    },
    for(provider) {
      const service = catalog.get(provider);
      assert(service, "unknown_connector");
      return service;
    },
  };
  async function reconcile() {
    await Promise.all(
      Array.from(catalog, async ([provider, service]) => {
        const { rows } = await pool.query(dueQuery, [provider]);
        await Promise.all(
          rows.map(async ({ tenant, id }) => {
            try {
              await service.reconcile(
                service.scope(tenant, provider),
                id,
                false,
              );
            } catch {
              console.warn("live_lookup_unavailable");
            }
          }),
        );
      }),
    );
    await pool.query(
      "UPDATE live_checks SET outcome='expired',finished_at=clock_timestamp() WHERE outcome='checking' AND created_at<=clock_timestamp()-interval '60 seconds'",
    );
    await pool.query(
      "UPDATE live_collections SET next_action=NULL WHERE next_action IS NOT NULL AND created_at<=now()-interval '30 minutes'",
    );
  }
  const routing = new LiveRouting({
    catalog,
    drafts,
    bucket: (tenant, id) =>
      createHash("sha256")
        .update(tenant + ":" + id)
        .digest()
        .readUInt32BE(0) % 100,
    elapsed: () => performance.now(),
    run: (tenant, fn) =>
      transact(tenant, true, (tx, db, actor) => {
        assert(actor, "forbidden");
        return fn({ ...tx, routes: routeStore(db, tenant, actor) });
      }),
  });
  const notifications = new LiveNotifications(liveQueue(vault), receiver);
  const monitor = new LiveMonitor({
    notifications,
    providers: [...catalog.keys()],
    secret: () => "whsec_" + randomBytes(32).toString("base64"),
    run: (tenant, fn) =>
      transact(tenant, true, (tx, db, actor) => {
        assert(actor, "forbidden");
        return fn({
          ...tx,
          store: monitorStore(db, tenant, actor, vault, () =>
            disconnectAlerts(db, tenant),
          ),
        });
      }),
  });
  async function deliver() {
    await pool.query(
      "UPDATE live_deliveries SET state='dead',reason='network',due_at=NULL WHERE event='webhook.test' AND state IN ('queued','sending') AND created_at<=now()-interval '1 minute'",
    );
    await Promise.all(
      Array.from({ length: 4 }, async () => {
        try {
          await notifications.deliver();
        } catch {
          console.warn("live_delivery_unavailable");
        }
      }),
    );
  }
  // A read-only projection must never queue payment dispatch behind a dashboard poll.
  const snapshot = <T>(
    tenant: string,
    fn: (db: DB, actor: string, paused: boolean) => Promise<T>,
  ) =>
    transaction(async (db) => {
      await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
      const actor = managerSession();
      assert(actor.tenant === tenant, "forbidden");
      await recheck(db);
      return fn(
        db,
        actor.person,
        (await accountStore(db).settings(tenant)).suspended,
      );
    });
  const channels = new Notifications(
    (tenant, write, work) => {
      const access = async (db: DB, actor: string, paused: boolean) =>
        work(
          await notificationStore(
            db,
            tenant,
            actor,
            paused,
            vault,
            code,
            origin,
          ),
        );
      return write
        ? transact(tenant, true, (tx, db, actor) => {
            assert(actor, "forbidden");
            return access(db, actor, tx.paused);
          })
        : snapshot(tenant, access);
    },
    notificationQueue(vault, registry, origin),
    registry,
  );
  async function sendNotices() {
    await Promise.all([channels.deliver(), channels.deliver()]);
  }
  const cases = new Discrepancies({
    uuid: randomUUID,
    ...caseRuntime(
      (tenant, write, fn) =>
        !write
          ? snapshot(tenant, fn)
          : transact(tenant, true, (tx, db, actor) => {
              assert(actor, "forbidden");
              return fn(db, actor, tx.paused);
            }),
      { payouts: reviewPayouts, lines: loadLines, publish },
    ),
  });
  const alerts = new LiveNotifications(alertQueue(vault), receiver);
  async function checkCases() {
    await discoverMerchants();
    await Promise.all([cases.poll(), cases.poll()]);
  }
  async function deliverAlerts() {
    await Promise.all([alerts.deliver(), alerts.deliver()]);
  }
  const settlements = new Settlements({
    parse: parseStatement,
    fingerprint,
    read: (tenant, fn) =>
      snapshot(tenant, (db, actor, paused) =>
        fn({ paused, store: settlementStore(db, tenant, actor) }),
      ),
    run: (tenant, fn) =>
      transact(tenant, true, (tx, db, actor) => {
        assert(actor, "forbidden");
        return fn({
          paused: tx.paused,
          store: settlementStore(db, tenant, actor),
        });
      }),
  });
  const sync = new StatementSync({
    configure,
    read,
    manage: (tenant, fn) =>
      transact(tenant, true, (tx, db, actor) => {
        assert(actor, "forbidden");
        return fn(sourceCatalog(db, tenant, actor, tx.paused, vault));
      }),
    ...sourceQueue(vault, {
      async authorize(db, tenant, actor) {
        try {
          assert(
            manager(await membership(db, actor, tenant, true)),
            "sync_access",
          );
        } catch {
          assert(false, "sync_access");
        }
        assert(
          !(await accountStore(db).settings(tenant)).suspended,
          "sync_access",
        );
      },
      async ingest(db, { source: s }, page) {
        const incoming =
          page.statement &&
          ("csv" in page.statement
            ? parseStatement(page.statement)
            : page.statement);
        if (s.driver === "adyen" && incoming) {
          assert(
            incoming.source === "adyen" &&
              incoming.batches.length === 1 &&
              incoming.batches[0].payout === String(s.position),
            "sync_sequence",
          );
        }
        return synchronize(
          db,
          s.tenant,
          s.actor,
          s.id,
          s.provider && s.store
            ? { provider: s.provider, store: s.store }
            : null,
          incoming,
          page.reversals,
        );
      },
    }),
  });
  const collectStatements = async () => {
    await Promise.all([sync.poll(), sync.poll()]);
  };
  const api = merchantApi(
    transact,
    policy,
    routing,
    catalog.get("jeko"),
    max,
    hostedMax,
    (id) => refundGateways.get(id),
    (id) => disputeGateways.get(id),
    vault,
    catalog,
    registry,
  );
  return {
    operations: (tenant: string, filter: OperationFilter) =>
      snapshot(tenant, (db) => productionOperations(db, tenant, filter)),
    overview: (tenant: string) =>
      snapshot(tenant, (db) => productionOverview(db, tenant)),
    ...api,
    services,
    reconcile: async () => {
      await Promise.all([
        reconcile(),
        api.refunds.poll(),
        api.disputes.poll(),
        api.subscriptions.poll(),
        api.billing.poll(),
      ]);
    },
    routing,
    monitor,
    deliver,
    settlements,
    sync,
    collectStatements,
    cases,
    channels,
    receipts: new Receipts(receiveReports(vault, origin)),
    sendNotices,
    checkCases,
    deliverAlerts,
  };
}
export async function startLive(
  runtime: ReturnType<typeof liveRuntime>,
  port = 4603,
  host = "127.0.0.1",
  background = true,
) {
  const managers: Managers = {
    current: managerSession,
    confirm: confirmManager,
    limit: (person) => limit("live:" + person, 60),
  };
  @Module({
    controllers: [
      ProductionController,
      BillingController,
      BillingAdminController,
      InvoiceController,
      SubscriptionController,
      SubscriptionAdminController,
      SubscriptionPayerController,
      DisputeController,
      DisputeAdminController,
      RefundController,
      RefundAdminController,
      CheckoutController,
      CheckoutAdminController,
      PayerController,
      MerchantPaymentController,
      LiveKeyController,
      NotificationController,
      ReceiptController,
      CaseController,
      SourceController,
      SettlementController,
      LiveController,
    ],
    providers: [
      {
        provide: ProductionReporting,
        useValue: {
          overview: runtime.overview,
          operations: runtime.operations,
        },
      },
      { provide: Billing, useValue: runtime.billing },
      { provide: LiveSubscriptions, useValue: runtime.subscriptions },
      { provide: LiveDisputes, useValue: runtime.disputes },
      { provide: LiveRefunds, useValue: runtime.refunds },
      { provide: Checkouts, useValue: runtime.checkouts },
      { provide: MerchantPayments, useValue: runtime.payments },
      { provide: LiveKeys, useValue: runtime.liveKeys },
      { provide: LiveServices, useValue: runtime.services },
      { provide: LiveRouting, useValue: runtime.routing },
      { provide: LiveMonitor, useValue: runtime.monitor },
      { provide: MerchantReconciliation, useValue: runtime.reconciliations },
      { provide: Settlements, useValue: runtime.settlements },
      { provide: Notifications, useValue: runtime.channels },
      { provide: Receipts, useValue: runtime.receipts },
      { provide: Discrepancies, useValue: runtime.cases },
      { provide: StatementSync, useValue: runtime.sync },
      { provide: Managers, useValue: managers },
    ],
  })
  class LiveApp {}
  const app = await NestFactory.create<NestExpressApplication>(LiveApp, {
    logger: false,
    rawBody: true,
  });
  app.useGlobalFilters(new Errors());
  let count = 0,
    reports = 0;
  let apiCalls = 0,
    payerCalls = 0;
  const quota = setInterval(() => {
    count = 0;
    reports = 0;
    apiCalls = 0;
    payerCalls = 0;
  }, 60000);
  quota.unref();
  app.use((req: Request, res: Response, next: NextFunction) => {
    const payer =
      req.path === "/v1/checkout/subscription" ||
      req.path.startsWith("/v1/checkout/subscription/invoices/")
        ? "Bearer sub_live_"
        : req.path === "/v1/checkout"
          ? "Bearer cs_live_"
          : undefined;
    const id = randomUUID();
    res.set({
      "x-request-id": id,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    });
    if (
      req.path !== "/health" &&
      (payer
        ? ++payerCalls
        : req.path.startsWith("/v1/merchant/")
          ? ++apiCalls
          : req.path.startsWith("/hooks/alerts/")
            ? ++reports
            : ++count) > 1200
    )
      return res.status(429).json({ code: "rate_limit", requestId: id });
    if (req.path.startsWith("/v1/merchant/") || payer) {
      if (
        !payer &&
        req.get("Payrako-Environment") !== undefined &&
        req.get("Payrako-Environment") !== "production"
      )
        return res
          .status(409)
          .json({ code: "environment_changed", requestId: id });
      if (!req.headers.authorization?.startsWith(payer ?? "Bearer prk_live_"))
        return res.status(401).json({ code: "unauthorized", requestId: id });
      if (
        req.method === "POST" &&
        (!req.is("application/json") || req.get("content-encoding"))
      ) {
        return res.status(415).json({ code: "invalid_request", requestId: id });
      }
      return next();
    }
    if (req.path.startsWith("/v1/")) {
      if (!req.headers.authorization?.startsWith("Bearer usr_"))
        return res.status(401).json({ code: "unauthorized", requestId: id });
      return personalSession(req, res, next, "production");
    }
    return next();
  });
  // The evidence envelope is larger only for authenticated dispute submissions.
  app.useBodyParser("json", {
    limit: "4300kb",
    inflate: false,
    type: (req) =>
      req.method === "POST" &&
      req.headers["content-type"]?.split(";")[0] === "application/json" &&
      /^\/v1\/(?:live\/disputes|merchant\/disputes\/[a-fA-F0-9-]{36}\/respond)$/.test(
        req.url?.split("?")[0] ?? "",
      ),
  });
  app.useBodyParser("json", {
    limit: "8kb",
    type: (req) =>
      req.url?.split("?")[0] === "/v1/checkout/subscription" ||
      req.url?.split("?")[0] === "/v1/checkout" ||
      req.url?.startsWith("/v1/merchant/") ||
      false,
  });
  // Allow JSON-escaped UTF-8 statements. The parser also enforces 256 KiB of CSV.
  app.useBodyParser("json", {
    limit: "600kb",
    type: (request) =>
      request.url === "/v1/live/settlements" &&
      request.headers["content-type"]?.split(";")[0] === "application/json",
  });
  // Keep Nest's standard JSON limit and raw-body signature support on every other route.
  app.useBodyParser("json");
  await app.listen(port, host);
  function schedule(task: () => Promise<void>, delay: number, warning: string) {
    let busy = false;
    const timer = background
      ? setInterval(async () => {
          if (busy) return;
          busy = true;
          try {
            await task();
          } catch {
            console.warn(warning);
          } finally {
            busy = false;
          }
        }, delay)
      : undefined;
    timer?.unref();
    return timer;
  }
  const timer = schedule(
    runtime.reconcile,
    15000,
    "live_reconciliation_unavailable",
  );
  const notices = schedule(
    runtime.sendNotices,
    2000,
    "notice_send_unavailable",
  );
  const clean = schedule(cleanNotices, 3600000, "notice_cleanup_unavailable");
  const auditCases = schedule(
    runtime.checkCases,
    5000,
    "case_scan_unavailable",
  );
  const alerts = schedule(
    runtime.deliverAlerts,
    3000,
    "case_alert_unavailable",
  );
  const statements = schedule(
    runtime.collectStatements,
    5000,
    "statement_sync_unavailable",
  );
  const deliveries = schedule(
    runtime.deliver,
    3000,
    "live_deliveries_unavailable",
  );
  app.getHttpServer().once("close", () => {
    clearInterval(timer);
    clearInterval(notices);
    clearInterval(clean);
    clearInterval(auditCases);
    clearInterval(alerts);
    clearInterval(statements);
    clearInterval(deliveries);
    clearInterval(quota);
  });
  return app;
}
if (require.main === module) {
  assert(
    process.env.PAYRAKO_ENV === "merchant-live" &&
      process.env.DATABASE_URL &&
      !process.env.PAYRAKO_VAULT_KEYS &&
      !process.env.API_KEY &&
      !process.env.MERCHANT_TRIAL_KEY &&
      (process.env.CHECKOUT_KEY?.length ?? 0) >= 32,
    "invalid_live_config",
  );
  const runtime = liveRuntime(
    [liveJeko(fetch), liveStripe(fetch), liveAdyen(fetch)],
    process.env.PAYRAKO_LIVE_KEYS ?? "",
    Number(process.env.PAYRAKO_LIVE_LIMIT ?? 1000),
    Number(process.env.PAYRAKO_HOSTED_LIMIT ?? 1000),
  );
  startLive(runtime, 4603, "0.0.0.0").then((app) =>
    process.once("SIGTERM", () => void app.close().then(() => pool.end())),
  );
}
