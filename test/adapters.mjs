import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  stripeTest,
  adyenTest,
} from "../dist/modules/connectors/infrastructure/hosted.js";
test("Stripe rejects live keys", () =>
  assert.throws(() => stripeTest("not-a-test-key")));
for (const [name, adapter] of [
  ["Stripe", stripeTest("sk_test_" + randomUUID())],
  ["Adyen", adyenTest("placeholder", "demo")],
]) {
  test(name + " refuses invalid commands before HTTP", async () => {
    const base = {
      id: randomUUID(),
      amount: 1,
      currency: "USD",
      returnUrl: "https://example.test/complete",
    };
    await assert.rejects(adapter.checkout({ ...base, amount: -1 }));
    await assert.rejects(
      adapter.checkout({ ...base, returnUrl: "http://example.test/" }),
    );
    await assert.rejects(adapter.refund(base, ""));
  });
}
