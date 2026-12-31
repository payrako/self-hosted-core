import { z } from "zod";
import type { AccessKeys, RecurringGateway } from "../public-api";
import type { exchange } from "./live-hosted";
import { pending } from "./live-hosted";
import { adyenLink } from "../application/hosted";
type Call = (
  k: AccessKeys,
  path: string,
  body?: object,
  attempt?: string,
  timeout?: number,
) => ReturnType<typeof exchange>;
const stored = z.object({
  storedPaymentMethods: z
    .array(
      z.object({
        id: z.string().regex(/^[a-zA-Z0-9_-]{4,150}$/),
        type: z.literal("scheme"),
        supportedRecurringProcessingModels: z
          .array(z.string())
          .refine((models) => models.includes("Subscription")),
      }),
    )
    .length(1),
});
const result = z.object({
  pspReference: z.string().regex(/^[a-zA-Z0-9]{8,80}$/),
  resultCode: z.string(),
  merchantReference: z.string().optional(),
});
export function adyenRecurring(call: Call): RecurringGateway {
  return {
    async mandate(k, p, session) {
      if (!adyenLink.test(session) || k.storeId !== k.merchantAccount) return;
      // The first transaction id identifies exactly one enrollment, even after re-authorization.
      const query = new URLSearchParams({
        merchantAccount: k.storeId,
        shopperReference: p.operation,
      });
      const r = stored.safeParse(
        (await call(k, "storedPaymentMethods?" + query)).data,
      );
      if (!r.success) return;
      return {
        customer: p.operation,
        method: r.data.storedPaymentMethods[0].id,
      };
    },
    async renew(k, p, token) {
      if (k.storeId !== k.merchantAccount) throw Error("invalid_store");
      const r = await call(
        k,
        "payments",
        {
          merchantAccount: k.storeId,
          reference: p.operation,
          amount: { value: p.amount, currency: p.currency },
          paymentMethod: {
            type: "scheme",
            storedPaymentMethodId: token.method,
          },
          shopperReference: token.customer,
          shopperInteraction: "ContAuth",
          recurringProcessingModel: "Subscription",
          returnUrl: k.successUrl,
        },
        p.id,
      );
      if ([400, 401, 403, 422].includes(r.status))
        return { status: "rejected", reason: "provider" };
      const parsed = result.safeParse(r.data);
      if (!parsed.success) return { status: "unknown" };
      const s = parsed.data;
      if (s.merchantReference && s.merchantReference !== p.operation)
        return { status: "unknown" };
      if (["Refused", "Cancelled"].includes(s.resultCode))
        return { status: "declined", reference: s.pspReference };
      // The signed AUTHORISATION is authoritative, including when the HTTP reply was lost.
      return pending(s.pspReference);
    },
  };
}
