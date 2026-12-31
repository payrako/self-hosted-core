import { renewalIntent } from "./stripe-recurring";
import { z } from "zod";
import Stripe from "stripe";
import type {
  Charge,
  DisputeGateway,
  Condition,
  DisputeNotice,
} from "../application/disputes";
import type { AccessKeys } from "../application/live-account";
import { stripeSession } from "../application/hosted";
import { exchange, type Transport } from "./live-hosted";

const id = z.string().regex(/^dp_[a-zA-Z0-9]{1,100}$/);
const charge = z.string().regex(/^ch_[a-zA-Z0-9]{1,100}$/);
const base = z.object({
  id,
  object: z.literal("dispute"),
  livemode: z.literal(true),
  amount: z.int().positive().max(10000000),
  currency: z.enum(["usd", "eur"]),
});
const state = base.extend({
  reason: z.string().regex(/^[a-z_]{1,80}$/),
  status: z.string(),
  evidence_details: z.object({
    due_by: z.int().nonnegative().max(4102444800).nullable(),
    has_evidence: z.boolean(),
    past_due: z.boolean(),
    submission_count: z.int().nonnegative(),
  }),
});
const expanded = state.extend({
  charge: z.object({
    id: charge,
    object: z.literal("charge"),
    livemode: z.literal(true),
    payment_intent: z.string().regex(/^pi_[a-zA-Z0-9]+$/),
    currency: z.string(),
    captured: z.literal(true),
    paid: z.literal(true),
    amount_captured: z.int().positive(),
  }),
  payment_intent: z.string(),
});
const sessions = z.object({
  object: z.literal("list"),
  has_more: z.literal(false),
  data: z
    .array(
      z.object({
        id: z.string().regex(stripeSession),
        object: z.literal("checkout.session"),
        mode: z.literal("payment"),
        status: z.literal("complete"),
        payment_status: z.literal("paid"),
        livemode: z.literal(true),
        currency: z.string(),
        amount_total: z.int(),
        payment_intent: z.string(),
        client_reference_id: z.uuid(),
        metadata: z.object({
          payrako_attempt: z.uuid(),
          payrako_account: z.string(),
        }),
      }),
    )
    .length(1),
});
const phases: Record<string, Condition> = {
  warning_needs_response: "inquiry",
  warning_under_review: "under_review",
  warning_closed: "closed",
  prevented: "won",
  needs_response: "needs_response",
  under_review: "under_review",
  appeal_under_review: "under_review",
  won: "won",
  lost: "lost",
};
const condition = (v: string): Condition =>
  Object.hasOwn(phases, v) ? phases[v] : "review";
export function stripeNotice(
  eventId: string,
  event: string,
  data: unknown,
): DisputeNotice | undefined {
  if (
    !/^charge\.dispute\.(created|updated|closed|funds_reinstated|funds_withdrawn)$/.test(
      event,
    )
  )
    return;
  const parsed = base.extend({ charge }).safeParse(data);
  if (!parsed.success) return;
  const d = parsed.data;
  return {
    kind: "dispute",
    eventId,
    event,
    external: d.id,
    original: d.charge,
    amount: d.amount,
    currency: d.currency.toUpperCase(),
  };
}
const matches = (c: Charge, d: z.infer<typeof base>, origin: string) =>
  d.id === c.external &&
  origin === c.original &&
  d.amount === c.amount &&
  d.currency.toUpperCase() === c.currency;
type Call = (
  keys: AccessKeys,
  path: string,
  form?: URLSearchParams,
  attempt?: string,
  timeout?: number,
) => ReturnType<typeof exchange>;
export function stripeDisputes(
  call: Call,
  transport: Transport,
): DisputeGateway {
  return {
    project(events, reading) {
      if (!reading) throw Error("missing observation");
      const { status, reason, dueAt } = reading;
      return {
        status,
        reason,
        dueAt,
        funds: events.includes("charge.dispute.funds_reinstated")
          ? "reinstated"
          : events.includes("charge.dispute.funds_withdrawn")
            ? "withdrawn"
            : "unreported",
      };
    },
    async read(keys, c) {
      if (!id.safeParse(c.external).success) return;
      const response = await call(
        keys,
        "/disputes/" + c.external + "?expand%5B%5D=charge",
        undefined,
        undefined,
        5000,
      );
      const detail = expanded.safeParse(response.data);
      if (!detail.success) return;
      const d = detail.data;
      if (
        !matches(c, d, d.charge.id) ||
        d.charge.payment_intent !== d.payment_intent ||
        d.charge.currency !== d.currency ||
        d.amount > d.charge.amount_captured
      )
        return;
      const evidence = d.evidence_details;
      const baseReading = {
        external: c.external,
        original: c.original,
        amount: c.amount,
        currency: c.currency,
        status: condition(d.status),
        reason: d.reason,
        dueAt:
          evidence.due_by === null ? null : new Date(evidence.due_by * 1000),
        staged:
          evidence.has_evidence ||
          evidence.past_due ||
          evidence.submission_count > 0,
      };
      const list = await call(
        keys,
        "/checkout/sessions?payment_intent=" +
          encodeURIComponent(d.payment_intent) +
          "&limit=2",
        undefined,
        undefined,
        5000,
      );
      const parsed = sessions.safeParse(list.data);
      if (!parsed.success) {
        if (
          !z
            .object({
              object: z.literal("list"),
              has_more: z.literal(false),
              data: z.array(z.unknown()).length(0),
            })
            .safeParse(list.data).success
        )
          return;
        const direct = renewalIntent.safeParse(
          (
            await call(
              keys,
              "/payment_intents/" + d.payment_intent,
              undefined,
              undefined,
              5000,
            )
          ).data,
        );
        if (!direct.success) return;
        const p = direct.data;
        if (
          p.id !== d.payment_intent ||
          p.status !== "succeeded" ||
          p.amount_received !== p.amount ||
          p.amount !== d.charge.amount_captured ||
          p.currency !== d.currency ||
          p.metadata.payrako_account !== keys.storeId
        )
          return;
        return {
          ...baseReading,
          session: p.id,
          paymentId: p.metadata.payrako_id,
          attempt: p.metadata.payrako_attempt,
          total: p.amount,
        };
      }
      const s = parsed.data.data[0];
      if (
        s.payment_intent !== d.payment_intent ||
        s.metadata.payrako_account !== keys.storeId ||
        s.currency !== d.currency ||
        s.amount_total !== d.charge.amount_captured
      )
        return;
      return {
        ...baseReading,
        paymentId: s.client_reference_id,
        session: s.id,
        attempt: s.metadata.payrako_attempt,
        total: s.amount_total,
      };
    },
    async options(_keys, _charge, status, reading) {
      if (
        !reading ||
        reading.status !== status ||
        reading.staged ||
        !reading.dueAt
      )
        return;
      return {
        accept: status === "needs_response",
        text: true,
        maxPdfBytes: 3145728,
        strategies: [
          {
            code: "evidence",
            satisfied: false,
            documents: [
              {
                code: "uncategorized_file",
                requirement: "Optional",
                available: false,
              },
            ],
          },
        ],
      };
    },
    async respond(keys, c, cmd, attempt) {
      const form = new URLSearchParams();
      if (cmd.action === "defend") {
        if (cmd.message) form.set("evidence[uncategorized_text]", cmd.message);
        const attachment = cmd.documents?.[0];
        if (attachment) {
          const bytes = Buffer.from(attachment.content, "base64");
          const data = new FormData();
          const pdf = bytes[0] === 37;
          data.append("purpose", "dispute_evidence");
          data.append(
            "file",
            new Blob([new Uint8Array(bytes)], {
              type: pdf ? "application/pdf" : "image/jpeg",
            }),
            pdf ? "evidence.pdf" : "evidence.jpg",
          );
          const result = await exchange(
            transport,
            new URL("https://files.stripe.com/v1/files"),
            {
              Authorization: "Bearer " + keys.apiKey,
              "Stripe-Version": Stripe.API_VERSION,
              "Idempotency-Key": attempt + "-file",
            },
            data,
            7000,
          );
          const file = z
            .object({
              object: z.literal("file"),
              purpose: z.literal("dispute_evidence"),
              id: z.string().regex(/^file_[a-zA-Z0-9]+$/),
            })
            .safeParse(result.data);
          if (!file.success) return { outcome: "failed" };
          form.set("evidence[uncategorized_file]", file.data.id);
        }
        form.set("submit", "true");
      }
      const r = await call(
        keys,
        "/disputes/" + c.external + (cmd.action === "accept" ? "/close" : ""),
        form,
        attempt,
        7000,
      );
      const d = base.extend({ charge, status: z.string() }).safeParse(r.data);
      if (!d.success || !matches(c, d.data, d.data.charge))
        return {
          outcome: [400, 401, 402, 403, 404].includes(r.status)
            ? "failed"
            : "unknown",
        };
      const status = condition(d.data.status);
      if (
        cmd.action === "accept"
          ? status !== "lost"
          : !["under_review", "won", "lost", "closed"].includes(status)
      )
        return { outcome: "unknown" };
      return { outcome: "sent", status };
    },
  };
}
