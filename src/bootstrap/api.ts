import "reflect-metadata";
import { Module } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import type { Request, Response, NextFunction } from "express";
import { randomUUID } from "node:crypto";
import { instrument } from "../platform/telemetry";
import { checkConfig } from "../modules/identity/public-api";
import { Errors } from "../transport/http/errors";
import { CasesController } from "../modules/disputes/presentation/controller";
import { MerchantsController } from "../modules/merchants/presentation/controller";
import { PaymentsController } from "../modules/payments/presentation/controller";
import { ReportingController } from "../modules/reporting/presentation/controller";
import { RoutingController } from "../modules/routing/presentation/controller";
import { SubscriptionsController } from "../modules/subscriptions/presentation/controller";
import { WebhooksController } from "../modules/webhooks/presentation/controller";
import { Reports } from "../modules/reporting/public-api";
import { PostgresReports } from "../modules/reporting/infrastructure/postgres";
import { hydrate } from "../modules/payments/infrastructure/postgres";
import { Payments } from "../modules/payments/public-api";
import { Cases } from "../modules/disputes/public-api";
import { Merchants } from "../modules/merchants/public-api";
import { Routing } from "../modules/routing/public-api";
import { Subscriptions } from "../modules/subscriptions/public-api";
import { Notifications } from "../modules/webhooks/public-api";
import { Outcomes } from "../modules/execution/public-api";
import { services } from "./wiring";

import { catalog, hasNativeHooks } from "../psp";
import { ConnectorRegistry } from "../modules/connectors/public-api";
import {
  ProviderVerifier,
  ProviderWebhookController,
} from "../modules/webhooks/presentation/provider-controller";
import { verifierFor } from "../modules/connectors/infrastructure/gateway";

import {
  AccessController,
  ConsoleAccess,
} from "../modules/identity/presentation/controller";
import { Identity } from "../modules/identity/application/identity";
import { identity, access, personalSession } from "./access";
import {
  CredentialController,
  ConsoleCredentials,
} from "../modules/credentials/presentation/controller";
import { consoleCredentials } from "./credentials";
import { environments } from "./environments";
import { Environments } from "../modules/merchants/application/environments";
import {
  EnvironmentController,
  EnvironmentAccess,
} from "../modules/merchants/presentation/environments";
import { assert } from "../shared-kernel/rules";
const environmentAccess: EnvironmentAccess = {
  async authenticate(header, person) {
    assert(header && /^Bearer usr_[\w-]{43}$/.test(header), "unauthorized");
    const digest = access.digest(header.slice(7));
    const who = await identity.authenticate(digest);
    assert(who.person === person, "unauthorized");
    await access.limit("environment:" + person, 60);
    return { person, digest };
  },
};
const api = services();
@Module({
  controllers: [
    EnvironmentController,
    AccessController,
    CredentialController,
    PaymentsController,
    CasesController,
    MerchantsController,
    ReportingController,
    RoutingController,
    SubscriptionsController,
    WebhooksController,
    ...(hasNativeHooks ? [ProviderWebhookController] : []),
  ],
  providers: [
    { provide: EnvironmentAccess, useValue: environmentAccess },
    { provide: Environments, useValue: environments },
    { provide: ConsoleCredentials, useValue: consoleCredentials },
    { provide: Identity, useValue: identity },
    { provide: ConsoleAccess, useValue: access },
    { provide: ProviderVerifier, useValue: { verify: verifierFor(catalog) } },
    { provide: ConnectorRegistry, useValue: catalog },
    { provide: Payments, useValue: api.payments },
    { provide: Cases, useValue: api.cases },
    { provide: Merchants, useValue: api.merchants },
    { provide: Routing, useValue: api.routing },
    { provide: Subscriptions, useValue: api.subscriptions },
    { provide: Notifications, useValue: api.notifications },
    { provide: Outcomes, useValue: api.outcomes },
    { provide: Reports, useValue: new PostgresReports(hydrate) },
  ],
})
class App {}
export async function start(port = Number(process.env.PORT || 4600)) {
  checkConfig();
  const app = await NestFactory.create(App, { rawBody: true, logger: false });
  app.useGlobalFilters(new Errors());
  const counters = new Map<string, number>();
  const timer = setInterval(() => counters.clear(), 60000);
  timer.unref();
  app.getHttpServer().once("close", () => clearInterval(timer));
  app.use((req: Request, res: Response, next: NextFunction) => {
    const id = randomUUID(),
      started = performance.now();
    instrument(res, started);
    res.set({
      "x-request-id": id,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    const ip = req.ip ?? "unknown",
      count = (counters.get(ip) ?? 0) + 1;
    counters.set(ip, count);
    if (count > 1200)
      return res.status(429).json({ code: "rate_limit", requestId: id });
    if (process.env.ACCESS_LOG === "1")
      res.on("finish", () =>
        console.log(
          JSON.stringify({
            id,
            status: res.statusCode,
            ms: Math.round(performance.now() - started),
          }),
        ),
      );
    return next();
  });
  app.use(personalSession);
  await app.listen(port, process.env.HOST || "127.0.0.1");
  return app;
}
