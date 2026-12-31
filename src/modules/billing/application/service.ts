import { assert, isRequestKey } from "../../../shared-kernel/rules";
import {
  offer,
  validatePrice,
  validateSale,
  type Command,
  type Profile,
  type Search,
} from "../domain/billing";
import {
  allocateCredit,
  creditableLines,
  validateTax,
  calculateBasket,
  type BasketInput,
  type CreditInput,
} from "../domain/fiscal";
import { settleCredit, checkAdjustment } from "./credit-refunds";
import type { Access, Ports, Unit, Store } from "./ports";
const admin = { kind: "admin" } as const;
async function catalog(db: Store, after?: string, reference?: string) {
  const list = await db.contracts(after, reference);
  return {
    taxRules: await db.rules(),
    products: await db.products(),
    plans: await db.plans(),
    agreements: list.slice(0, 25),
    nextCursor: list.length > 25 ? list[24].id : null,
  };
}
async function invoices(db: Store, q: Search) {
  const limit = q.limit ?? 20,
    rows = await db.invoices({ ...q, limit });
  return {
    data: rows.slice(0, limit),
    nextCursor: rows.length > limit ? rows[limit - 1].id : null,
  };
}
async function preview(db: Store, basket: BasketInput) {
  const prices = await db.linePlans(basket.lines.map((l) => l.planId));
  return calculateBasket(basket, prices, await db.rules(basket.country));
}
async function issueCredit(tx: Unit, input: CreditInput) {
  const { db } = tx,
    invoice = await db.invoice(input.invoiceId);
  const credit = allocateCredit(invoice, await db.notes(invoice.id), input);
  const schedule = await tx.lookup(invoice.subscriptionId);
  if (input.kind === "before_payment") {
    assert(
      ["pending", "past_due", "due"].includes(schedule.status) &&
        schedule.paid + 1 === invoice.cycle &&
        (schedule.paid > 0 || schedule.expiresAt > db.now),
      "credit_conflict",
    );
    await tx.repriceDue(schedule, !!input.closeAgreement);
    if (input.closeAgreement)
      await db.update(schedule.id, invoice.cycle, "void");
  } else await checkAdjustment(db, schedule, invoice);
  return (await db.credit(credit)).id;
}
export class Billing {
  constructor(private readonly ports: Ports) {}
  poll() {
    return this.ports.poll();
  }
  async grant(key: string): Promise<Access> {
    return {
      kind: "key",
      grant: await this.ports.authenticate(key, "billing"),
    };
  }
  catalog(scope: Access, after?: string, reference?: string) {
    return this.ports.run(scope, ({ db }) => catalog(db, after, reference));
  }
  preview(scope: Access, basket: BasketInput) {
    return this.ports.run(scope, async ({ db, checkLimit }) => {
      const result = await preview(db, basket);
      checkLimit(result.total, result.currency !== "XOF");
      return result;
    });
  }
  note(scope: Access, id: string, noteId: string) {
    return this.ports.run(scope, async ({ db }) => {
      await db.invoice(id);
      return db.note(noteId, id);
    });
  }
  panel() {
    return this.ports.run(admin, async ({ db, mfa, providers }) => ({
      ...(await catalog(db)),
      ...(await db.settings()),
      invoices: await invoices(db, {}),
      channels: await db.channels(),
      available: db.available,
      paused: db.paused,
      mfa: await mfa(),
      providers: await providers(),
    }));
  }
  configure(c: { version: number; enabled: boolean; profile: Profile }) {
    return this.ports.run(admin, async ({ db, mfa }) => {
      assert(await mfa(), "mfa_setup_required");
      assert(!c.enabled || (db.available && !db.paused), "billing_disabled");
      assert(c.version === (await db.settings()).version, "stale_version");
      const { days, channelId } = c.profile,
        channel = (await db.channels()).find((x) => x.id === channelId);
      assert(
        ((!channelId && !days.length) || (channel && days.length)) &&
          days.every((d, i) => !i || d > days[i - 1]),
        "invalid_reminders",
      );
      await db.configure(
        c.enabled,
        c.version + 1,
        c.profile,
        channel?.version ?? null,
      );
      await db.audit("settings", String(c.version + 1));
    });
  }
  list(scope: Access, q: Search) {
    return this.ports.run(scope, ({ db }) => invoices(db, q));
  }
  detail(scope: Access, id: string) {
    return this.ports.run(scope, async ({ db }) => {
      const invoice = await db.invoice(id),
        creditNotes = await db.notes(id);
      return {
        invoice,
        creditNotes,
        refundEligibility:
          invoice.status === "paid" && invoice.paymentId
            ? await db.refunds.eligibility(invoice.paymentId)
            : undefined,
        lines: creditableLines(invoice, creditNotes),
        reminders: await db.reminders(id),
      };
    });
  }
  async pdf(scope: Access, id: string, sid?: string, noteId?: string) {
    const data = await this.ports.run(scope, async ({ db }) => {
      const invoice = await db.invoice(id, sid);
      const note = noteId ? await db.note(noteId, id) : undefined;
      await db.audit(note ? "credit_pdf" : "pdf", noteId ?? id);
      return { ...(await db.document(invoice)), note };
    });
    return {
      filename: (data.note ?? data.invoice).number + ".pdf",
      contentType: "application/pdf" as const,
      base64: await this.ports.render(data),
    };
  }
  async payer(token: string, id: string, noteId?: string) {
    const link = await this.ports.resolve(token, false);
    return this.pdf(
      { kind: "system", tenant: link.tenant },
      id,
      link.id,
      noteId,
    );
  }
  private async execute(
    tx: Unit,
    c: Exclude<Command, { action: "refundCredit" }>,
    key: string,
  ) {
    const { db } = tx;
    switch (c.action) {
      case "tax":
        validateTax(c.input);
        return db.publish(c.input);
      case "credit":
        return issueCredit(tx, c.input);
      case "product":
        return db.addProduct(c.input);
      case "plan": {
        validatePrice(c.input);
        assert(
          !(await db.product(c.input.productId)).archived,
          "plan_archived",
        );
        return db.addPlan(c.input);
      }
      case "archive":
        await db.archive(c.input);
        return c.input.id;
      case "enroll": {
        const input = c.input,
          plan = await db.plan(input.planId);
        validateSale(input, plan);
        if (input.customer.notify) {
          const { profile, channelVersion } = await db.settings();
          const channel = (await db.channels()).find(
            (x) => x.id === profile?.channelId && x.version === channelVersion,
          );
          assert(
            channel &&
              (channel.medium === "email"
                ? input.customer.email
                : input.customer.phone),
            "invalid_reminders",
          );
        }
        const basket = input.basket
          ? await preview(db, input.basket)
          : undefined;
        if (basket) {
          assert(basket.lines[0].planId === plan.id, "incompatible_lines");
          assert(
            !basket.lines.some((l) => l.rule?.treatment === "reverse_charge") ||
              input.customer.taxId,
            "invalid_tax",
          );
        }
        const s = await tx.enroll(
          input,
          basket ? { ...plan, amount: basket.total } : plan,
          "billing." + key,
        );
        await db.attach(s, input, basket);
        if (!plan.trialDays) await tx.issue(s);
        return s.id;
      }
      case "quote": {
        const s = await tx.lookup(c.input.subscriptionId),
          account = await db.account(s.id);
        assert(!account?.basket, "incompatible_lines");
        assert(account && !account.pending, "billing_conflict");
        const q = offer(
          this.ports.uuid(),
          s,
          account.plan,
          await db.plan(c.input.planId),
          c.input,
          await db.current(s, c.input.mode),
          db.now,
        );
        await tx.validate(s, Math.max(q.amount, q.total));
        await db.saveQuote(q);
        return q.id;
      }
    }
  }
  write(scope: Access, c: Command, key: string) {
    assert(isRequestKey(key), "idempotency_required");
    const check = async (tx: Unit) => {
      const { db } = tx;
      if (scope.kind === "admin") assert(await tx.mfa(), "mfa_setup_required");
      if (
        scope.kind === "key" &&
        (c.action === "tax" ||
          c.action === "credit" ||
          c.action === "refundCredit")
      )
        assert(scope.grant.scopes.includes("fiscal"), "forbidden");
      if (
        scope.kind === "key" &&
        (c.action === "enroll" ||
          c.action === "quote" ||
          (c.action === "credit" && c.input.kind === "before_payment"))
      )
        assert(scope.grant.scopes.includes("subscriptions"), "forbidden");
      if (
        c.action === "refundCredit" ||
        (c.action === "credit" && c.input.refund)
      ) {
        assert(
          scope.kind === "admin" ||
            (scope.kind === "key" && scope.grant.scopes.includes("refunds")),
          "forbidden",
        );
      }
      const prior = await db.replay(key, c);
      if (!prior)
        assert(
          db.available && !db.paused && (await db.settings()).enabled,
          "billing_disabled",
        );
      return prior;
    };
    if (
      c.action === "refundCredit" ||
      (c.action === "credit" && c.input.refund)
    )
      return settleCredit(this.ports, scope, c, key, check);
    return this.ports.run(scope, async (tx) => {
      const { db } = tx;
      const prior = await check(tx);
      const id = prior ?? (await this.execute(tx, c, key));
      if (!prior) {
        await db.remember(key, c, id);
        await db.audit(c.action, id);
      }
      const replayed = !!prior;
      switch (c.action) {
        case "tax":
          return {
            replayed,
            value: { action: c.action, rule: await db.rule(id) },
          };
        case "credit":
          return {
            replayed,
            value: {
              action: c.action,
              creditNote: await db.note(id, c.input.invoiceId),
            },
          };
        case "product":
          return {
            replayed,
            value: { action: c.action, product: await db.product(id) },
          };
        case "plan":
          return {
            replayed,
            value: { action: c.action, plan: await db.plan(id) },
          };
        case "archive":
          return { replayed, value: { action: c.action, id } };
        case "quote":
          return {
            replayed,
            value: { action: c.action, quote: await db.quote(id) },
          };
        case "enroll": {
          const s = await tx.lookup(id);
          return {
            replayed,
            value: {
              action: c.action,
              id,
              reference: s.reference,
              revision: s.revision,
              status: s.status,
              url:
                s.status === "pending" && s.expiresAt > db.now
                  ? this.ports.link(id)
                  : null,
            },
          };
        }
      }
    });
  }
}
