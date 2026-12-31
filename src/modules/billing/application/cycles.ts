import { assert } from "../../../shared-kernel/rules";
import type { Cycle, Schedule } from "../domain/billing";
import type { Calendar, Store } from "./ports";

export class BillingCycle implements Cycle {
  constructor(
    private readonly db: Store,
    private readonly next: Calendar,
  ) {}
  async stopReminders(s: Schedule) {
    await this.db.stopReminders(s.id);
    await this.db.audit("unsubscribe", s.id);
  }
  async enabled(s: Schedule) {
    return (
      !(await this.db.account(s.id)) ||
      (this.db.available && (await this.db.settings()).enabled)
    );
  }
  async amount(s: Schedule) {
    const a = await this.db.account(s.id);
    if (!a) return s.amount;
    assert(
      this.db.available && (await this.db.settings()).enabled,
      "billing_disabled",
    );
    const invoice = await this.db.issued(s.id, s.paid + 1);
    assert(
      (a.basket?.total ?? a.plan.amount) === s.amount &&
        (!invoice || invoice.total === s.amount + a.adjustment),
      "billing_conflict",
    );
    const due = invoice?.balance ?? s.amount + a.adjustment;
    assert(due > 0, "credit_conflict");
    return due;
  }
  async trialDays(s: Schedule) {
    return (await this.db.account(s.id))?.plan.trialDays ?? 0;
  }
  async payer(s: Schedule) {
    const a = await this.db.account(s.id);
    if (!a) return;
    const { plan, adjustment, trialUntil } = a;
    const invoices = (await this.db.invoices({ limit: 10 }, s.id)).slice(0, 10);
    const notes = await this.db.summaries(
      invoices.filter((i) => i.credited).map((i) => i.id),
    );
    const credit =
      invoices.find(
        (i) =>
          i.cycle === s.paid + 1 &&
          ["open", "overdue", "processing", "review", "void"].includes(
            i.status,
          ),
      )?.credited ?? 0;
    return {
      reminders: a.notify,
      product: plan.product,
      plan: plan.name,
      trialDays: plan.trialDays,
      trialUntil: trialUntil?.toISOString() ?? null,
      once: plan.cadence === "once",
      adjustment,
      total: s.amount + adjustment - credit,
      credit: credit || undefined,
      breakdown: a.basket,
      proposal:
        s.status === "active" &&
        !a.pending &&
        this.db.available &&
        (await this.db.settings()).enabled
          ? await this.db.proposal(s)
          : null,
      invoices: invoices.map(({ id, number, status, total, issuedAt }) => ({
        id,
        number,
        status,
        total,
        issuedAt,
        creditNotes: notes.get(id),
      })),
    };
  }
  async accepted(s: Schedule, id: string) {
    const q = await this.db.proposal(s);
    assert(
      q &&
        q.id === id &&
        s.status === "active" &&
        s.nextDue &&
        s.nextDue > this.db.now &&
        q.previous === s.amount,
      "offer_expired",
    );
    assert(!(await this.db.plan(q.planId)).archived, "plan_archived");
    await this.db.current(s, q.mode);
    await this.db.accept(q);
    return q.amount;
  }
  async issue(s: Schedule) {
    const a = await this.db.account(s.id);
    if (!a || (await this.db.issued(s.id, s.paid + 1))) return;
    const settings = await this.db.settings();
    assert(settings.profile, "billing_disabled");
    const due = s.nextDue ?? this.db.now;
    const end =
      a.plan.cadence === "once"
        ? null
        : this.next(s.anchor ?? due, a.plan.cadence, due);
    await this.db.issue(s, a, settings, due, end);
  }
  async transition(s: Schedule, source: string) {
    if (!(await this.db.account(s.id))) return;
    const cycle = s.paid + 1;
    switch (source) {
      case "pause":
        assert(!(await this.db.issued(s.id, cycle)), "billing_conflict");
        return;
      case "trial":
        return this.db.trial(s);
      case "due":
        return this.issue(s);
      case "enrollment":
      case "renewal":
      case "approval":
        await this.issue(s);
        return this.db.update(s.id, cycle, "processing", s.paymentId);
      case "failed":
        return this.db.update(s.id, cycle, "overdue", s.paymentId);
      case "review":
        return this.db.update(s.id, cycle, "review", s.paymentId);
      case "paid":
      case "mandate_verified":
        return this.db.update(
          s.id,
          s.paid,
          s.provider === "adyen" ? "authorized" : "paid",
          s.paymentId,
        );
      case "cancel":
      case "expired":
      case "payer_cancel":
        return this.db.update(s.id, cycle, "void");
    }
  }
}
