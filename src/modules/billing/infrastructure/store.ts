import { createHash, createHmac } from "node:crypto";
import type { DB } from "../../../platform/postgres";
import { assert } from "../../../shared-kernel/rules";
import type { Sealer } from "../../credentials/public-api";
import type { Store, Agreement } from "../application/ports";
import type { Plan, Product, Command } from "../domain/billing";
import { customerContext } from "../public-api";
import { fiscalStore } from "./fiscal-store";
import { invoiceStore } from "./invoices";
const plans = `SELECT p.id,p.product_id "productId",x.name product,p.name,p.code,p.cadence,p.currency,p.amount,p.tax_bps "taxBps",p.trial_days "trialDays",p.archived OR x.archived AS archived FROM billing_plans p JOIN billing_products x ON x.tenant=p.tenant AND x.id=p.product_id WHERE p.tenant=$1`;
const products =
  "SELECT id,code,name,archived FROM billing_products WHERE tenant=$1";
type Context = {
  refunds: Store["refunds"];
  calendar: import("../application/ports").Calendar;
  capturedCollections: string;
  verified(id: string, prorate: boolean): Promise<boolean>;
  tenant: string;
  now: Date;
  vault: Sealer;
  secret: string;
  actor: string | null;
  keyId?: string;
  available: boolean;
  paused: boolean;
};
export function billingStore(db: DB, ctx: Context): Store {
  const { tenant, actor, keyId, now, vault, secret } = ctx;
  const hash = (key: string) => createHash("sha256").update(key).digest("hex");
  const fingerprint = (c: Command) =>
    createHmac("sha256", secret).update(JSON.stringify(c)).digest("hex");
  const plan = async (id: string) => {
    const r = await db.query<Plan>(plans + " AND p.id=$2", [tenant, id]);
    assert(r.rows[0], "not_found");
    return r.rows[0];
  };
  return {
    now,
    available: ctx.available,
    paused: ctx.paused,
    plan,
    refunds: ctx.refunds,
    ...fiscalStore(db, tenant, now, ctx.refunds),
    ...invoiceStore(db, tenant, !!keyId, now, vault, ctx.capturedCollections),
    async settings() {
      return (
        (
          await db.query(
            'SELECT version,enabled,profile,channel_version AS "channelVersion" FROM billing_profiles WHERE tenant=$1',
            [tenant],
          )
        ).rows[0] ?? {
          version: 0,
          enabled: false,
          profile: null,
          channelVersion: null,
        }
      );
    },
    async channels() {
      return (
        await db.query(
          "SELECT id,version,medium,provider,sender_hint AS sender FROM notice_channels WHERE tenant=$1 AND state='active' ORDER BY id FOR SHARE",
          [tenant],
        )
      ).rows;
    },
    async configure(enabled, version, profile, v) {
      await db.query(
        `INSERT INTO billing_profiles(tenant,actor,enabled,version,profile,channel_version) VALUES($1,$2,$3,$4,$5,$6)
 ON CONFLICT(tenant) DO UPDATE SET actor=$2,enabled=$3,version=$4,profile=$5,channel_version=$6,updated_at=clock_timestamp()`,
        [tenant, actor, enabled, version, profile, v],
      );
      await db.query(
        "UPDATE billing_reminders SET state='cancelled',finished_at=now() WHERE tenant=$1 AND state='queued' AND (NOT $2 OR channel_id IS DISTINCT FROM $3::uuid OR channel_version IS DISTINCT FROM $4 OR NOT days=ANY($5::int[]))",
        [tenant, enabled, profile.channelId, v, profile.days],
      );
    },
    async audit(action, id) {
      await db.query(
        "INSERT INTO credential_events(tenant,actor,action,subject) VALUES($1,$2,$3,$4)",
        [tenant, actor, "live.billing." + action, id],
      );
    },
    async replay(key, c) {
      const row = (
        await db.query(
          "SELECT * FROM billing_requests WHERE tenant=$1 AND hash=$2",
          [tenant, hash(key)],
        )
      ).rows[0];
      if (!row) return;
      assert(
        row.actor === actor &&
          row.key_id === (keyId ?? null) &&
          row.fingerprint === fingerprint(c),
        "idempotency_conflict",
      );
      return row.result_id;
    },
    async remember(key, c, id) {
      await db.query(
        "INSERT INTO billing_requests(tenant,hash,actor,key_id,fingerprint,action,result_id) VALUES($1,$2,$3,$4,$5,$6,$7)",
        [tenant, hash(key), actor, keyId ?? null, fingerprint(c), c.action, id],
      );
    },
    async linePlans(ids) {
      const r = await db.query<Plan>(plans + " AND p.id=ANY($2::uuid[])", [
        tenant,
        ids,
      ]);
      const byId = new Map(r.rows.map((row) => [row.id, row]));
      return ids.map((id) => {
        const p = byId.get(id);
        assert(p, "not_found");
        return p;
      });
    },
    async products() {
      return (
        await db.query<Product>(
          products + " ORDER BY archived,created_at DESC,id",
          [tenant],
        )
      ).rows;
    },
    async plans() {
      return (
        await db.query<Plan>(
          plans + " ORDER BY archived,p.created_at DESC,p.id",
          [tenant],
        )
      ).rows;
    },
    async contracts(after, reference) {
      const rows = await db.query(
        `SELECT s.id,s.provider,s.reference,s.status,s.revision,s.paid,s.next_due,a.trial_until,a.plan_id "planId",a.adjustment,a.change_pending pending, (a.basket->>'total')::int basket_total
 FROM billing_accounts a JOIN live_subscriptions s ON s.tenant=a.tenant AND s.id=a.subscription_id
 WHERE a.tenant=$1 AND (NOT $2 OR s.key_id IS NOT NULL) AND ($3::uuid IS NULL OR (a.created_at,a.subscription_id)<(SELECT created_at,subscription_id FROM billing_accounts WHERE tenant=$1 AND subscription_id=$3))
 AND ($4::text IS NULL OR s.reference=$4) ORDER BY a.created_at DESC,a.subscription_id DESC LIMIT 26`,
        [tenant, !!keyId, after ?? null, reference ?? null],
      );
      return rows.rows.map(
        ({ next_due, trial_until, basket_total, ...r }) =>
          ({
            ...r,
            basketTotal: basket_total ?? undefined,
            trialUntil: trial_until?.toISOString() ?? null,
            nextDue: next_due?.toISOString() ?? null,
          }) as Agreement,
      );
    },
    async product(id) {
      const row = (
        await db.query<Product>(products + " AND id=$2", [tenant, id])
      ).rows[0];
      assert(row, "not_found");
      return row;
    },
    async addProduct(input) {
      const r = await db.query(
        `INSERT INTO billing_products(tenant,code,name) SELECT $1,$2,$3 WHERE (SELECT count(*) FROM billing_products WHERE tenant=$1)<500 ON CONFLICT DO NOTHING RETURNING id`,
        [tenant, input.code, input.name],
      );
      assert(r.rowCount, "billing_conflict");
      return r.rows[0].id;
    },
    async addPlan(p) {
      const r = await db.query(
        `INSERT INTO billing_plans(tenant,product_id,code,name,cadence,currency,amount,tax_bps,trial_days)
 SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9 WHERE (SELECT count(*) FROM billing_plans WHERE tenant=$1)<2000 ON CONFLICT DO NOTHING RETURNING id`,
        [
          tenant,
          p.productId,
          p.code,
          p.name,
          p.cadence,
          p.currency,
          p.amount,
          p.taxBps,
          p.trialDays,
        ],
      );
      assert(r.rowCount, "billing_conflict");
      return r.rows[0].id;
    },
    async archive({ kind, id }) {
      const table = kind === "product" ? "billing_products" : "billing_plans";
      assert(
        (
          await db.query(
            "UPDATE " + table + " SET archived=true WHERE tenant=$1 AND id=$2",
            [tenant, id],
          )
        ).rowCount,
        "not_found",
      );
    },
    async attach(s, input, basket) {
      const data = vault.seal(customerContext(tenant, s.id), {
        data: JSON.stringify(input.customer),
      });
      await db.query(
        `INSERT INTO billing_accounts(tenant,subscription_id,plan_id,customer,consent_at,basket) VALUES($1,$2,$3,$4,$5,$6)`,
        [
          tenant,
          s.id,
          input.planId,
          data,
          input.customer.notify ? now : null,
          basket ?? null,
        ],
      );
    },
    async account(id) {
      const row = (
        await db.query(
          `SELECT basket,plan_id,adjustment,trial_until,change_pending,consent_at FROM billing_accounts WHERE tenant=$1 AND subscription_id=$2`,
          [tenant, id],
        )
      ).rows[0];
      if (!row) return;
      return {
        plan: await plan(row.plan_id),
        basket: row.basket ?? undefined,
        adjustment: row.adjustment,
        trialUntil: row.trial_until,
        pending: row.change_pending,
        notify: !!row.consent_at,
      };
    },
    async current(s, mode) {
      assert(s.anchor && s.nextDue && s.paymentId, "billing_conflict");
      const row = (
        await db.query(
          `SELECT due_at,period_end, EXISTS(SELECT 1 FROM billing_credit_notes n WHERE n.tenant=$1 AND n.invoice_id=i.id) credited FROM billing_invoices i WHERE tenant=$1 AND subscription_id=$2 AND cycle=$3 AND payment_id=$4 AND status IN ('paid','authorized')`,
          [tenant, s.id, s.paid, s.paymentId],
        )
      ).rows[0];
      const prorate = mode === "prorate";
      assert(
        row && (await ctx.verified(s.paymentId, prorate)),
        "billing_conflict",
      );
      // A missed or skipped period cannot create a credit on an unpaid interval.
      if (prorate) {
        assert(!row.credited, "credit_conflict");
        const paidThrough =
          s.paid === 1
            ? ctx.calendar(s.anchor, s.cadence, s.anchor)
            : row.period_end;
        assert(+paidThrough === +s.nextDue, "invalid_period");
      }
      return new Date(Math.max(+s.anchor, +row.due_at));
    },
    async stopReminders(id) {
      assert(
        (
          await db.query(
            "UPDATE billing_accounts SET consent_at=NULL WHERE tenant=$1 AND subscription_id=$2",
            [tenant, id],
          )
        ).rowCount,
        "not_found",
      );
      await db.query(
        `UPDATE billing_reminders r SET state='cancelled',finished_at=now() FROM billing_invoices i WHERE i.tenant=$1 AND i.subscription_id=$2 AND r.tenant=i.tenant AND r.invoice_id=i.id AND r.state='queued'`,
        [tenant, id],
      );
    },
    async trial(s) {
      await db.query(
        "UPDATE billing_accounts SET trial_until=$3 WHERE tenant=$1 AND subscription_id=$2",
        [tenant, s.id, s.nextDue],
      );
    },
    async proposal(s) {
      const row = (
        await db.query(
          `SELECT quote,expires_at FROM billing_offers WHERE tenant=$1 AND subscription_id=$2 AND revision=$3 AND accepted_at IS NULL ORDER BY created_at DESC LIMIT 1`,
          [tenant, s.id, s.revision],
        )
      ).rows[0];
      return row && row.expires_at > now ? row.quote : null;
    },
    async quote(id) {
      const row = (
        await db.query(
          "SELECT quote FROM billing_offers WHERE tenant=$1 AND id=$2",
          [tenant, id],
        )
      ).rows[0];
      assert(row, "not_found");
      return row.quote;
    },
    async saveQuote(q) {
      await db.query(
        "INSERT INTO billing_offers(tenant,subscription_id,id,revision,quote,expires_at) VALUES($1,$2,$3,$4,$5,$6)",
        [tenant, q.subscriptionId, q.id, q.revision, q, q.expiresAt],
      );
    },
    async accept(q) {
      assert(
        (
          await db.query(
            "UPDATE billing_offers SET accepted_at=$3 WHERE tenant=$1 AND id=$2 AND accepted_at IS NULL AND expires_at>clock_timestamp()",
            [tenant, q.id, now],
          )
        ).rowCount,
        "offer_expired",
      );
      assert(
        (
          await db.query(
            "UPDATE billing_accounts SET plan_id=$3,adjustment=$4,change_pending=true WHERE tenant=$1 AND subscription_id=$2 AND NOT change_pending",
            [tenant, q.subscriptionId, q.planId, q.adjustment],
          )
        ).rowCount,
        "billing_conflict",
      );
    },
  };
}
