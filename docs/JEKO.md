# Direct Jèko collections in the local sandbox

The optional `jeko` adapter implements [Jèko's direct payment request](https://developer.jeko.africa/docs/payments/api-direct). [Jèko operates a single production environment](https://developer.jeko.africa/docs/getting-started/operation-api). Payrako connects a protocol client to a separate local HTTP emulator. It never contacts Jèko, sends a real USSD request or reads live credentials. Use fictitious numbers only.

For a personal workspace use [live Jèko collections](LIVE-COLLECTIONS.md). The [original merchant tool](JEKO-MERCHANT.md) remains available separately. The test below is entirely simulated.

## Enable and preview

1. Back up the sandbox, then apply [migration 004](../migrations/004.sql) before upgrading the API and workers. It adds two nullable attempt columns. Compose runs the migration at startup.
2. From the sibling deploy repository, run `PAYRAKO_SANDBOX_CONNECTORS=jeko sh local.sh up`. Keep the same connector list across the API and workers. With standalone processes use the same sandbox secrets everywhere and run `node dist/psp/jeko/emulator.js` alongside the API and worker. The default emulator listens on 127.0.0.1 port 4619.
3. In Connectors, connect Jèko for the merchant. The API equivalent is `POST /v1/accounts` with `{"provider":"jeko","enabled":true}`. Read `GET /v1/accounts` to discover the direct methods, currencies and phone pattern. Account activation leaves the routing policy unchanged.
4. Add `jeko` to the draft order, retain the existing processors and simulate the direct command below. Publish with the current policy version. The preview must contain only `jeko`. Unbound commands continue using other eligible processors.

## Collect 4,900 XOF

From a merchant server, submit `POST /v1/operations` with the merchant bearer token, JSON content type and a stable `Idempotency-Key` unique to this order. Preserve that key and the original command across transport retries.

```json
{
  "kind": "payment",
  "amount": 4900,
  "currency": "XOF",
  "boundTo": "jeko",
  "direct": {
    "paymentMethod": "wave",
    "payerPhone": "+2250700000000"
  }
}
```

This connector accepts automatic XOF collections only. Manual capture, refund, transfer, recurring debit and simulated failure scenarios are unavailable. A phone number is required for every method. Use 225 or +225, then 01, 05 or 07 and eight digits.

The [protocol adapter](../src/psp/jeko/protocol.ts) converts 4,900 XOF into `amountCents: 490000`. It sets `paymentDetails.type` to `redirect` and **always** sends `paymentDetails.data.forceProviderDirect: true`. The merchant server supplies the operator and phone. The account configuration supplies the store, authentication headers and return URLs. Payrako rejects checkout overrides and customer-supplied URLs.

Save the returned operation ID. Read `GET /v1/operations/{id}` while awaiting confirmation. Initial admission can return `queued`. The worker records one attempt before making the request.

| Method | Action while processing | Local behavior |
| --- | --- | --- |
| `wave`, `orange`, `djamo` | `nextAction.type === "redirect"` | Offer the approved operator URL. Confirm the simulation in the opened tab. |
| `mtn`, `moov` | `nextAction.type === "ussd"` | Stay on the current screen. The emulator confirms automatically. Discard any hosted URL. |

An absent or untrusted URL is never offered to the payer. There is no Payrako checkout link for these operations. Only `succeeded` confirms collection. A return URL, page load or button click is insufficient evidence. Do not log phone numbers, action links, auth headers or provider bodies.

## Failure and reconciliation

- The generated merchant reference binds the operation, attempt and operator. The provider request UUID is recorded separately on the attempt. Never resend to another processor after dispatch. A transport failure, consumed reference or ambiguous provider error can still precede settlement. Investigate `unknown` operations using the existing attempt.
- The [status lookup](https://developer.jeko.africa/api-reference/payment-requests/PaymentRequests_getPaymentRequest) uses the saved request ID and respects the provider polling interval across restarts. A definitive result requires matching merchant, request, reference, status, amount and currency. Expiration hides further action and leaves room for a late success.
- The emulator sends [native callbacks](https://developer.jeko.africa/docs/webhooks/integration) to `POST /hooks/{tenant}/jeko`. The adapter authenticates the raw bytes using the merchant's webhook secret. Only successful payment events with matching store, operator, reference and amount qualify. Store and business notifications for one request share the same inbox key. The API acknowledges accepted receipts with HTTP 200. Payrako's outbound merchant events use their own signature format.
- While queued, the phone is encrypted with a key derived from the stable sandbox checkout secret. The worker removes it from the stored command on claim. Action URLs are encrypted on the attempt and removed at settlement. Preserve the secret while work is pending. The demo emulator keeps requests in memory and expires open links after 30 minutes. Restarting it discards its ledger.
- Drain in-flight collections before removing the connector or rolling back to older images. Restore a compatible policy and disable the account before removing the startup option. Follow the [withdrawal procedure](CONNECTORS.md#failure-handling-and-removal).

## Verification

Run `pnpm connector:check jeko`, then `PAYRAKO_ENV=sandbox PAYRAKO_SANDBOX_CONNECTORS=jeko pnpm contracts` to inspect the extended schema under `dist/contracts/sandbox/`. The default v1 snapshot stays unchanged. The [protocol tests](../test/jeko.mjs) and [database tests](../test/jeko-sandbox.mjs) run under `pnpm test`. The deploy repository includes a five-operator browser test.

This sandbox has no live switch. Public production use still requires a separately reviewed environment, merchant-owned credentials and webhook secrets, verified operator origins, real return URLs and provider validation.
