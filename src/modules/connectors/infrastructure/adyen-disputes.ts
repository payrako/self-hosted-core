import { z } from "zod";
import type { LiveAccount } from "../application/live-account";
import type {
  DisputeNotice,
  DisputeGateway,
  Charge,
  Condition,
  Projection,
} from "../application/disputes";
import { exchange, type Transport } from "./live-hosted";
const codes = new Set([
  "REQUEST_FOR_INFORMATION",
  "NOTIFICATION_OF_CHARGEBACK",
  "INFORMATION_SUPPLIED",
  "CHARGEBACK",
  "CHARGEBACK_REVERSED",
  "SECOND_CHARGEBACK",
  "DISPUTE_DEFENSE_PERIOD_ENDED",
  "ISSUER_RESPONSE_TIMEFRAME_EXPIRED",
  "PREARBITRATION_WON",
  "PREARBITRATION_LOST",
  "PREARBITRATION_OPEN",
  "PREARBITRATION_ACCEPTED",
  "PREARBITRATION_DECLINED",
  "PREARBITRATION_ISSUER_WITHDRAWN",
  "SCHEME_ARBITRATION",
  "SCHEME_ARBITRATION_WON",
  "SCHEME_ARBITRATION_LOST",
]);
const reference = /^[a-zA-Z0-9]{8,80}$/;
export function adyenNotice(item: {
  eventCode: string;
  pspReference: string;
  originalReference?: string | null;
  success: string;
  amount: { value: number; currency: string };
}): DisputeNotice | undefined {
  const {
    eventCode: event,
    pspReference: external,
    originalReference: original,
    amount,
  } = item;
  if (
    !codes.has(event) ||
    item.success !== "true" ||
    !original ||
    !reference.test(original) ||
    !reference.test(external) ||
    !["USD", "EUR"].includes(amount.currency) ||
    amount.value <= 0 ||
    amount.value > 10000000
  )
    return;
  return {
    kind: "dispute",
    eventId: [external, event, original, amount.currency, amount.value].join(
      ":",
    ),
    event,
    external,
    original,
    amount: amount.value,
    currency: amount.currency,
  };
}
const result = z.object({
  disputeServiceResult: z.object({ success: z.boolean() }),
});
const code = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/);
const reasons = result.extend({
  defenseReasons: z
    .array(
      z.object({
        defenseReasonCode: code,
        satisfied: z.boolean(),
        defenseDocumentTypes: z
          .array(
            z.object({
              available: z.boolean(),
              defenseDocumentTypeCode: code,
              requirementLevel: z.enum([
                "Required",
                "OneOrMore",
                "Optional",
                "AlternativeRequired",
              ]),
            }),
          )
          .max(50)
          .optional(),
      }),
    )
    .max(100)
    .optional(),
});
export function adyenDisputes(transport: Transport): DisputeGateway {
  async function call(
    keys: LiveAccount,
    c: Charge,
    method: string,
    input: object = {},
  ) {
    if (!reference.test(c.external) || keys.merchantAccount !== keys.storeId)
      throw Error("account mismatch");
    const r = await exchange(
      transport,
      new URL(
        "https://ca-live.adyen.com/ca/services/DisputeService/v30/" + method,
      ),
      {
        "X-API-Key": keys.apiKey,
        "Content-Type": "application/json",
      },
      JSON.stringify({
        merchantAccountCode: keys.storeId,
        disputePspReference: c.external,
        ...input,
      }),
      6000,
    );
    return r.data;
  }
  async function strategies(keys: LiveAccount, c: Charge) {
    const v = reasons.safeParse(
      await call(keys, c, "retrieveApplicableDefenseReasons"),
    );
    if (!v.success || !v.data.disputeServiceResult.success) return;
    return (v.data.defenseReasons ?? []).map((x) => ({
      code: x.defenseReasonCode,
      satisfied: x.satisfied,
      documents: (x.defenseDocumentTypes ?? []).map((d) => ({
        code: d.defenseDocumentTypeCode,
        requirement: d.requirementLevel,
        available: d.available,
      })),
    }));
  }
  return {
    project: adyenState,
    async options(keys, c, status) {
      const list = await strategies(keys, c);
      if (!list) return;
      return {
        accept: status === "needs_response",
        text: false,
        maxPdfBytes: 2000000,
        strategies: list,
      };
    },
    async respond(keys, c, cmd) {
      if (cmd.action === "defend" && cmd.documents?.length) {
        const uploaded = await call(keys, c, "supplyDefenseDocument", {
          defenseDocuments: cmd.documents.map((d) => ({
            defenseDocumentTypeCode: d.type,
            content: d.content,
            contentType:
              Buffer.from(d.content.slice(0, 4), "base64")[0] === 37
                ? "application/pdf"
                : "image/jpeg",
          })),
        });
        const saved = result.safeParse(uploaded);
        if (!saved.success || !saved.data.disputeServiceResult.success)
          return { outcome: "failed" };
        const list = await strategies(keys, c);
        if (!list?.some((s) => s.code === cmd.reasonCode && s.satisfied))
          return { outcome: "failed" };
      }
      const answer =
        cmd.action === "accept"
          ? await call(keys, c, "acceptDispute")
          : await call(keys, c, "defendDispute", {
              defenseReasonCode: cmd.reasonCode,
            });
      const parsed = result.safeParse(answer);
      if (!parsed.success) return { outcome: "unknown" };
      if (!parsed.data.disputeServiceResult.success)
        return { outcome: "failed" };
      return {
        outcome: "sent",
        status: cmd.action === "accept" ? "accepted" : "under_review",
      };
    },
  };
}
// Standard webhook HMAC covers the event code. It omits additionalData and eventDate.
// Fold the complete set of signed facts so redelivery and ordering are immaterial.
export function adyenState(events: string[]): Projection {
  const has = (...codes: string[]) => codes.some((c) => events.includes(c));
  const lost = has(
    "SECOND_CHARGEBACK",
    "SCHEME_ARBITRATION_LOST",
    "PREARBITRATION_LOST",
  );
  const won = has(
    "SCHEME_ARBITRATION_WON",
    "PREARBITRATION_WON",
    "ISSUER_RESPONSE_TIMEFRAME_EXPIRED",
  );
  const status: Condition =
    lost && won
      ? "review"
      : lost
        ? "lost"
        : won
          ? "won"
          : has("DISPUTE_DEFENSE_PERIOD_ENDED")
            ? "closed"
            : has(
                  "SCHEME_ARBITRATION",
                  "PREARBITRATION_OPEN",
                  "PREARBITRATION_DECLINED",
                  "PREARBITRATION_ACCEPTED",
                  "PREARBITRATION_ISSUER_WITHDRAWN",
                )
              ? "review"
              : has("CHARGEBACK_REVERSED")
                ? "reversed"
                : has("INFORMATION_SUPPLIED")
                  ? "under_review"
                  : has("NOTIFICATION_OF_CHARGEBACK", "CHARGEBACK")
                    ? "needs_response"
                    : "inquiry";
  return {
    status,
    funds: has("SECOND_CHARGEBACK")
      ? "withdrawn"
      : has("CHARGEBACK_REVERSED")
        ? "reinstated"
        : has("CHARGEBACK")
          ? "withdrawn"
          : "unreported",
    reason: null,
    dueAt: null,
  };
}
