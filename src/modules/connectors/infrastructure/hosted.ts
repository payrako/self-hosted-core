import type { HostedCheckout, RefundGateway } from "../application/ports";
import Stripe from "stripe";
import {
  Client,
  CheckoutAPI,
  EnvironmentEnum,
  Types,
} from "@adyen/api-library";
import { z } from "zod";
import { assert } from "../../../shared-kernel/rules";
const TestPayment = z.strictObject({
  id: z.uuid(),
  amount: z.int().positive().max(99999999),
  currency: z.enum(["EUR", "USD"]),
  returnUrl: z.url({ protocol: /^https$/ }),
});
type Payment = z.infer<typeof TestPayment>;
type SandboxConnector = HostedCheckout & RefundGateway;
export function stripeTest(key: string): SandboxConnector {
  assert(key.startsWith("sk_test_"), "test_key_required");
  const client = new Stripe(key, { timeout: 8000, maxNetworkRetries: 0 });
  return {
    async checkout(raw) {
      const p = TestPayment.parse(raw);
      const result = await client.checkout.sessions.create(
        {
          mode: "payment",
          client_reference_id: p.id,
          success_url: p.returnUrl,
          cancel_url: p.returnUrl,
          line_items: [
            {
              quantity: 1,
              price_data: {
                unit_amount: p.amount,
                currency: p.currency.toLowerCase(),
                product_data: { name: "Payrako test" },
              },
            },
          ],
        },
        { idempotencyKey: p.id },
      );
      assert(result.url, "missing_checkout");
      return { session: result.id, url: result.url };
    },
    async refund(raw, reference) {
      const p = TestPayment.parse(raw);
      assert(/^pi_[a-zA-Z0-9]+$/.test(reference), "invalid_reference");
      const result = await client.refunds.create(
        { payment_intent: reference, amount: p.amount },
        { idempotencyKey: p.id },
      );
      return { reference: result.id };
    },
  };
}
export function adyenTest(
  apiKey: string,
  merchantAccount: string,
): SandboxConnector {
  assert(apiKey && merchantAccount, "config_required");
  const api = new CheckoutAPI(
    new Client({
      apiKey,
      environment: EnvironmentEnum.TEST,
      connectionTimeoutMillis: 8000,
    }),
  );
  const params = (p: Payment) => ({
    reference: p.id,
    merchantAccount,
    amount: { value: p.amount, currency: p.currency },
  });
  return {
    async checkout(raw) {
      const p = TestPayment.parse(raw);
      const result = await api.PaymentsApi.sessions(
        {
          ...params(p),
          returnUrl: p.returnUrl,
          mode: Types.checkout.CreateCheckoutSessionRequest.ModeEnum.Hosted,
        },
        { idempotencyKey: p.id },
      );
      assert(result.url, "missing_checkout");
      return { session: result.id, url: result.url };
    },
    async refund(raw, reference) {
      const p = TestPayment.parse(raw);
      assert(/^[a-zA-Z0-9]{10,32}$/.test(reference), "invalid_reference");
      const result = await api.ModificationsApi.refundCapturedPayment(
        reference,
        params(p),
        { idempotencyKey: p.id },
      );
      return { reference: result.pspReference };
    },
  };
}
