import { assert } from "../../../shared-kernel/rules";
export type Status =
  | "pending"
  | "active"
  | "due"
  | "processing"
  | "paused"
  | "past_due"
  | "review"
  | "completed"
  | "cancelled"
  | "expired";
export type Terms = {
  reference: string;
  provider: string;
  method: string;
  amount: number;
  currency: "USD" | "EUR" | "XOF";
  cadence: "week" | "month" | "year";
  cycles?: number | null;
};
export type Agreement = Terms & {
  tenant: string;
  id: string;
  actor: string | null;
  keyId: string | null;
  store: string;
  status: Status;
  revision: number;
  paid: number;
  paymentId: string | null;
  anchor: Date | null;
  nextDue: Date | null;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
  reason: string | null;
};
export type Change = {
  action: "pause" | "resume" | "cancel";
  revision: number;
  consent: true;
};
export const automatic = (s: Terms) => s.method === "hosted";
export const final = (s: Agreement) =>
  ["cancelled", "completed", "expired"].includes(s.status);
export const needsPayer = (s: Agreement) =>
  ["pending", "due", "past_due"].includes(s.status);
export function nextDate(anchor: Date, cadence: Terms["cadence"], after: Date) {
  const a = anchor.getTime(),
    b = after.getTime();
  if (cadence === "week") {
    const week = 7 * 86400000;
    return new Date(a + Math.max(1, Math.floor((b - a) / week) + 1) * week);
  }
  // Calculate every date from the original day, including leap years and short months.
  const step = cadence === "month" ? 1 : 12;
  const months =
    (after.getUTCFullYear() - anchor.getUTCFullYear()) * 12 +
    after.getUTCMonth() -
    anchor.getUTCMonth();
  function at(n: number) {
    const start = new Date(a);
    start.setUTCMonth(anchor.getUTCMonth() + n * step + 1, 0);
    start.setUTCDate(Math.min(anchor.getUTCDate(), start.getUTCDate()));
    return start;
  }
  const n = Math.max(1, Math.floor(months / step));
  const candidate = at(n);
  return candidate > after ? candidate : at(n + 1);
}
export function control(s: Agreement, c: Change, now: Date) {
  assert(s.revision === c.revision, "stale_version");
  assert(!final(s), "invalid_subscription_state");
  if (c.action === "cancel")
    return { ...s, status: "cancelled" as const, nextDue: null, reason: null };
  if (c.action === "pause") {
    assert(
      !!s.anchor && (s.status === "active" || s.status === "due"),
      "invalid_subscription_state",
    );
    return { ...s, status: "paused" as const, nextDue: null, reason: null };
  }
  assert(s.status === "paused" && s.anchor, "invalid_subscription_state");
  return {
    ...s,
    status: "active" as const,
    nextDue: nextDate(s.anchor, s.cadence, now),
    reason: null,
  };
}
export function settled(s: Agreement, now: Date): Agreement {
  const paid = s.paid + 1;
  const done = paid === s.cycles;
  return {
    ...s,
    paid,
    status: done ? "completed" : "active",
    reason: null,
    nextDue: done ? null : nextDate(s.anchor!, s.cadence, now),
  };
}
export function snapshot(s: Agreement) {
  const {
    id,
    provider,
    status,
    amount,
    currency,
    cadence,
    paid,
    paymentId,
    revision,
  } = s;
  return {
    id,
    provider,
    status,
    amount,
    currency,
    cadence,
    paid,
    paymentId,
    revision,
    nextDue: s.nextDue?.toISOString() ?? null,
  };
}
export function view(s: Agreement) {
  return {
    ...snapshot(s),
    environment: "live" as const,
    reference: s.reference,
    method: s.method,
    automatic: automatic(s) && s.cycles !== 1,
    cycles: s.cycles ?? null,
    reason: s.reason,
    createdAt: s.createdAt.toISOString(),
    updatedAt: s.updatedAt.toISOString(),
    expiresAt: s.expiresAt.toISOString(),
    anchor: s.anchor?.toISOString() ?? null,
  };
}
