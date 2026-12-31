import { assert } from "../../../shared-kernel/rules";
import { round, totals, type Invoice, type Plan } from "./billing";

import type {
  TaxInput,
  TaxRule,
  BasketInput,
  Breakdown,
  Amounts,
  Line,
  CreditNote,
  CreditInput,
  CreditAmounts,
} from "./documents";
export type * from "./documents";
export function validateTax(rule: TaxInput) {
  assert(
    rule.treatment === "taxable" || (rule.taxBps === 0 && rule.basis),
    "invalid_tax",
  );
}
function sum(lines: Amounts[]) {
  return lines.reduce(
    (a, l) => ({
      net: a.net + l.net,
      tax: a.tax + l.tax,
      total: a.total + l.total,
    }),
    { net: 0, tax: 0, total: 0 },
  );
}
export function calculateBasket(
  input: BasketInput,
  plans: Plan[],
  rules: TaxRule[],
): Breakdown {
  const base = plans[0];
  assert(
    base && input.lines.length === plans.length && plans.length <= 20,
    "incompatible_lines",
  );
  const lines = input.lines.map((item, index) => {
    const plan = plans[index],
      rule = rules.find(
        (r) => r.country === input.country && r.category === item.category,
      );
    assert(
      plan.id === item.planId &&
        plan.currency === base.currency &&
        plan.cadence === base.cadence &&
        plan.trialDays === base.trialDays,
      "incompatible_lines",
    );
    assert(!plan.archived, "plan_archived");
    assert(
      rule?.enabled && rule.version === item.version,
      "tax_rule_unavailable",
    );
    validateTax(rule);
    const units = BigInt(item.quantity) * BigInt(plan.amount);
    const inclusive = item.pricing === "inclusive",
      bps = BigInt(rule.taxBps);
    const tax = round(units * bps, 10000n + (inclusive ? bps : 0n));
    const total = Number(units) + (inclusive ? 0 : tax);
    return {
      line: index + 1,
      planId: plan.id,
      description: plan.product + " / " + plan.name,
      quantity: item.quantity,
      unitAmount: plan.amount,
      pricing: item.pricing,
      rule,
      taxBps: rule.taxBps,
      net: total - tax,
      tax,
      total,
    };
  });
  const totals = sum(lines);
  assert(totals.total > 0 && totals.total <= 10000000, "invalid_amount");
  return { country: input.country, currency: base.currency, lines, ...totals };
}
export function invoiceAmounts(
  plan: Plan,
  adjustment: number,
  basket?: Breakdown,
) {
  if (!basket) return totals(plan.amount, adjustment, plan.taxBps);
  assert(!adjustment, "incompatible_lines");
  const first = basket.lines[0].taxBps;
  const mixedRates = basket.lines.some((l) => l.taxBps !== first);
  return {
    amount: basket.total,
    adjustment: 0,
    taxBps: mixedRates ? 0 : first,
    mixedRates,
    tax: basket.tax,
    net: basket.net,
    total: basket.total,
    breakdown: basket,
  };
}
export function invoiceLines(i: Invoice): Line[] {
  return (
    i.breakdown?.lines ?? [
      {
        line: 1,
        description: i.product + " / " + i.plan,
        quantity: 1,
        unitAmount: i.total,
        pricing: "inclusive",
        taxBps: i.taxBps,
        net: i.net,
        tax: i.tax,
        total: i.total,
      },
    ]
  );
}
export function creditableLines(invoice: Invoice, history: CreditNote[]) {
  const creditsByLine = new Map<number, { tax: number; total: number }>();
  for (const note of history)
    for (const c of note.lines) {
      const v = creditsByLine.get(c.line) ?? { tax: 0, total: 0 };
      v.tax += c.tax;
      v.total += c.total;
      creditsByLine.set(c.line, v);
    }
  return invoiceLines(invoice).map((line) => {
    const credits = creditsByLine.get(line.line) ?? { tax: 0, total: 0 };
    return {
      ...line,
      credited: credits.total,
      creditedTax: credits.tax,
      remaining: line.total - credits.total,
    };
  });
}
export function allocateCredit(
  invoice: Invoice,
  history: CreditNote[],
  c: CreditInput,
): CreditAmounts {
  const before = c.kind === "before_payment";
  assert(!before || !c.refund, "credit_not_paid");
  assert(
    c.invoiceId === invoice.id &&
      (before
        ? ["open", "overdue"].includes(invoice.status)
        : invoice.status === "paid"),
    "credit_conflict",
  );
  assert(
    history.length < 100 && sum(history).total === c.expectedCredited,
    "credit_conflict",
  );
  const available = creditableLines(invoice, history);
  assert(
    c.lines.length > 0 &&
      new Set(c.lines.map((x) => x.line)).size === c.lines.length,
    "credit_limit",
  );
  const lines = c.lines.map(({ line, amount }) => {
    const l = available[line - 1];
    assert(
      l &&
        l.line === line &&
        Number.isSafeInteger(amount) &&
        amount > 0 &&
        amount <= l.remaining,
      "credit_limit",
    );
    // Cumulative allocation ensures every partition restores exactly the original tax.
    const tax =
      round(BigInt(l.credited + amount) * BigInt(l.tax), BigInt(l.total)) -
      l.creditedTax;
    return { line, net: amount - tax, tax, total: amount };
  });
  const totals = sum(lines),
    left = invoice.total - c.expectedCredited - totals.total;
  assert(left >= 0 && (history.length < 99 || left === 0), "credit_limit");
  assert(!!c.closeAgreement === (before && left === 0), "close_required");
  assert(
    !before || !left || left >= (invoice.currency === "XOF" ? 1 : 50),
    "credit_limit",
  );
  return {
    invoiceId: invoice.id,
    invoiceNumber: invoice.number,
    currency: invoice.currency,
    kind: c.kind,
    reason: c.reason,
    lines,
    ...totals,
  };
}
