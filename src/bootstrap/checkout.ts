import { z } from "zod";
import { assert } from "../shared-kernel/rules";
import { transaction, type DB } from "../platform/postgres";
import { Checkouts, type CheckoutPorts } from "../modules/checkout/public-api";
import { store, issuer } from "../modules/checkout/infrastructure/store";
import { links } from "../modules/checkout/infrastructure/links";
import { limit } from "../modules/identity/infrastructure/postgres";
import { paymentViews } from "../modules/live-collections/infrastructure/merchant";
import type {
  MerchantSession,
  PaymentSession,
} from "../modules/live-collections/public-api";
import type { Machine } from "../modules/credentials/public-api";
import { managerSession } from "./access";

export function checkoutConfig(intentKey: string) {
  const raw = process.env.PAYRAKO_CHECKOUT_ORIGIN ?? "";
  const secret = process.env.PAYRAKO_CHECKOUT_SIGNING_KEY ?? "";
  if (raw || secret) {
    const url = new URL(raw);
    assert(
      url.protocol === "https:" &&
        url.origin === raw &&
        url.hostname.includes(".") &&
        /^[a-f0-9]{64}$/.test(secret) &&
        secret !== intentKey &&
        secret !== process.env.CHECKOUT_KEY,
      "invalid_live_config",
    );
  }
  const urls = z
    .record(z.uuid(), z.url({ protocol: /^https$/ }))
    .parse(JSON.parse(process.env.PAYRAKO_CHECKOUT_RETURNS || "{}"));
  for (const value of Object.values(urls)) {
    const url = new URL(value);
    assert(
      !url.username &&
        !url.password &&
        !url.hash &&
        !url.search &&
        url.hostname.includes(".") &&
        value.startsWith("https://"),
      "invalid_live_config",
    );
  }
  return { origin: raw, secret, urls };
}
type Settings = ReturnType<typeof checkoutConfig>;
type Access = {
  enabled: (tenant: string) => boolean;
  authenticate: CheckoutPorts["authenticate"];
  engine: CheckoutPorts["engine"];
  run<T>(
    grant: Machine,
    fn: (tx: PaymentSession, db: DB) => Promise<T>,
  ): Promise<T>;
  admin<T>(
    tenant: string,
    fn: (tx: MerchantSession, db: DB, actor: string | null) => Promise<T>,
  ): Promise<T>;
};
export function checkout(access: Access, config: Settings) {
  const signed = links(config.origin, config.secret);
  function records(
    db: DB,
    tenant: string,
    tx: MerchantSession,
    actor: string | null,
    key?: string,
  ) {
    return store(db, {
      tenant,
      actor,
      issuer: key,
      now: tx.now,
      paused: tx.paused,
      available: !!config.origin && access.enabled(tenant),
      returnUrl: config.urls[tenant] ?? null,
      payments: (ids) => paymentViews(db, tenant, ids),
    });
  }
  return new Checkouts({
    engine: access.engine,
    authenticate: access.authenticate,
    admin(fn) {
      const { tenant } = managerSession();
      return access.admin(tenant, (tx, db, actor) =>
        fn(records(db, tenant, tx, actor)),
      );
    },
    run(grant, fn) {
      return access.run(grant, (tx, db) =>
        fn(records(db, grant.tenant, tx, null, grant.keyId), tx),
      );
    },
    link: signed.link,
    async resolve(token, write) {
      const id = signed.verify(token);
      const grant = await transaction((db) => issuer(db, id));
      await limit(
        "checkout:" + id + (write ? ":write" : ":read"),
        write ? 8 : 30,
        60,
      );
      return { grant, id };
    },
  });
}
