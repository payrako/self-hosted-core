import { adyenRecurring } from "./adyen-recurring";
import { adyenDisputes, adyenNotice } from "./adyen-disputes";
import { adyenRefunds, adyenEvidence } from "./adyen-refunds";
import type { DisputeNotice } from "../application/disputes";
import type { RefundProof } from "../application/refunds";
import { hmacValidator, Types } from "@adyen/api-library";
import { z } from "zod";
import type {
  AccessKeys,
  LiveConnector,
  LookupNotice,
} from "../application/live";
import {
  adyenLink,
  adyenPrefix,
  adyenKey,
  adyenMerchant,
} from "../application/hosted";
import {
  exchange,
  hosted,
  hostedPayments,
  pending,
  trustedLink,
  type Transport,
} from "./live-hosted";

const money = z.object({ currency: z.string(), value: z.int() });
const link = z.object({
  id: z.string().regex(adyenLink),
  merchantAccount: z.string(),
  reference: z.uuid(),
  amount: money,
  reusable: z.literal(false).optional(),
  manualCapture: z.literal(false).optional(),
  status: z.enum(["active", "paymentPending", "completed", "expired"]),
  url: z.string().nullish(),
});
const notification = z.object({
  live: z.literal("true"),
  notificationItems: z
    .array(
      z.object({
        NotificationRequestItem: z.object({
          pspReference: z.string().min(1).max(80),
          originalReference: z.string().nullish(),
          merchantAccountCode: z.string(),
          merchantReference: z.string(),
          amount: money,
          eventDate: z.string(),
          eventCode: z.string(),
          success: z.enum(["true", "false"]),
          additionalData: z.object({
            hmacSignature: z.string(),
            paymentLinkId: z.string().optional(),
          }),
        }),
      }),
    )
    .min(1)
    .max(32),
});
const validator = new hmacValidator();
const hosts = [
  "adyen.link",
  "eu.adyen.link",
  "us.adyen.link",
  "au.adyen.link",
  "in.adyen.link",
  "ap.adyen.link",
  "pay.adyen.link",
];
export function liveAdyen(fetcher: Transport): LiveConnector {
  function call(
    keys: AccessKeys,
    path: string,
    body?: object,
    attempt?: string,
    timeoutMs?: number,
  ) {
    if (
      !keys.livePrefix ||
      !adyenPrefix.test(keys.livePrefix) ||
      !keys.merchantAccount ||
      !adyenMerchant.test(keys.merchantAccount) ||
      !adyenKey.test(keys.apiKey) ||
      keys.apiKey === keys.merchantAccount
    )
      throw Error("invalid_live_key");
    const url = new URL(
      "https://" +
        keys.livePrefix +
        "-checkout-live.adyenpayments.com/checkout/v72/" +
        path,
    );
    return exchange(
      fetcher,
      url,
      {
        "X-API-Key": keys.apiKey,
        "Content-Type": "application/json",
        ...(attempt ? { "Idempotency-Key": attempt } : {}),
      },
      body ? JSON.stringify(body) : undefined,
      timeoutMs,
    );
  }
  return {
    id: "adyen",
    refunds: adyenRefunds(call),
    disputes: adyenDisputes(fetcher),
    recurring: adyenRecurring(call),
    ...hosted,
    async stores(keys, timeoutMs) {
      const merchantAccount = keys.merchantAccount;
      if (!merchantAccount) return "credentials";
      // Read-only Checkout capability discovery. No shopper or payment request is created.
      const response = await call(
        keys,
        "paymentMethods",
        { merchantAccount },
        undefined,
        timeoutMs,
      );
      const methods = z
        .object({ paymentMethods: z.array(z.object({ type: z.string() })) })
        .safeParse(response.data);
      if (!methods.success) return response.reason;
      if (!methods.data.paymentMethods.length) return "disabled";
      return [{ id: merchantAccount, name: "Adyen" }];
    },
    ...hostedPayments({
      create(keys, p) {
        if (keys.storeId !== keys.merchantAccount) throw Error("invalid_store");
        const body = {
          merchantAccount: keys.storeId,
          reference: p.operation,
          amount: { currency: p.currency, value: p.amount },
          ...(p.enrollment
            ? {
                shopperReference: p.operation,
                storePaymentMethodMode:
                  Types.checkout.PaymentLinkRequest.StorePaymentMethodModeEnum
                    .Enabled,
                recurringProcessingModel:
                  Types.checkout.PaymentLinkRequest.RecurringProcessingModelEnum
                    .Subscription,
                allowedPaymentMethods: ["scheme"],
              }
            : {}),
          reusable: false,
          manualCapture: false,
          returnUrl: keys.successUrl,
          expiresAt: new Date(Date.now() + 1800000),
        } satisfies Types.checkout.PaymentLinkRequest;
        return call(keys, "paymentLinks", body, p.id);
      },
      retrieve(keys, id) {
        if (!adyenLink.test(id)) throw Error("invalid_request");
        return call(keys, "paymentLinks/" + id);
      },
      parse(keys, p, data, expectedId) {
        const result = link.safeParse(data);
        if (!result.success) return;
        const s = result.data;
        if (
          (expectedId && expectedId !== s.id) ||
          s.merchantAccount !== keys.storeId ||
          s.reference !== p.operation ||
          s.amount.value !== p.amount ||
          s.amount.currency !== p.currency
        )
          return;
        if (s.status === "completed")
          return { ...p, status: "confirmed", reference: s.id };
        if (s.status === "expired")
          return { status: "declined", reference: s.id };
        return pending(
          s.id,
          s.status === "active" ? trustedLink(s.url, hosts, s.id) : undefined,
        );
      },
    }),
    verify(keys, input) {
      if (!keys.webhookSecret) return null;
      try {
        const payload = notification.parse(
          JSON.parse(Buffer.from(input.raw).toString("utf8")),
        );
        const notices: (LookupNotice | RefundProof | DisputeNotice)[] = [];
        for (const {
          NotificationRequestItem: item,
        } of payload.notificationItems) {
          if (
            !validator.validateHMAC(
              item as Types.notification.NotificationRequestItem,
              keys.webhookSecret,
            )
          )
            return null;
          if (item.merchantAccountCode !== keys.storeId) continue;
          const dispute = adyenNotice(item);
          if (dispute) {
            notices.push(dispute);
            continue;
          }
          const evidence = adyenEvidence(item);
          if (evidence) notices.push(evidence);
          if (
            item.eventCode !== "AUTHORISATION" ||
            item.merchantAccountCode !== keys.storeId ||
            !z.uuid().safeParse(item.merchantReference).success
          )
            continue;
          // additionalData.paymentLinkId is not covered by the Standard HMAC.
          // It can only suggest an ID for a full, authenticated GET.
          const candidate = item.additionalData.paymentLinkId;
          notices.push({
            eventId: item.pspReference + ":" + item.success,
            authorization: {
              reference: item.pspReference,
              success: item.success === "true",
            },
            reference: item.merchantReference,
            currency: item.amount.currency,
            amount: item.amount.value,
            requestId:
              candidate && adyenLink.test(candidate) ? candidate : undefined,
          });
        }
        return notices;
      } catch {
        return null;
      }
    },
  };
}
