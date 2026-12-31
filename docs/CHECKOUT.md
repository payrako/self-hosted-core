# Merchant checkout · v1

A merchant server creates a time-limited session for a fixed order. The payer confirms on a dedicated origin. The PSP account, payment limits, routing and reconciliation remain those of the merchant. Read [the merchant API prerequisites](MERCHANT-API.md), [merchant OpenAPI](../contracts/0.1.0/merchant.json) and [the decision record](adr/0019-hosted-checkout.md).

## Activate in stages

1. Take and validate a database backup. Apply migrations through [017](../migrations/017.sql) before upgrading any writer. Drain older application workers that could reserve an order without checking checkout sessions. Upgrade the private live service, dashboard and payer app with admission disabled. Leave the sandbox root on its separate host.
2. Complete the merchant API operator steps, including the stable intent key, approved tenant UUIDs, grant, provider accounts, ceilings and network isolation. For mobile payments configure Jèko for Côte d’Ivoire. For EUR or USD publish an eligible hosted policy and complete the Stripe or Adyen account and receipt checks. Verify recovery and delivery of signed events.
3. Set `PAYRAKO_CHECKOUT_ORIGIN` on the private live service and the payer app to the same dedicated HTTPS origin, e.g. `https://pay.example.org`, with no path or trailing slash. Inject `PAYRAKO_CHECKOUT_SIGNING_KEY` **only into the live service** as an independent 32-byte random secret in 64 lowercase hex digits. Keep it stable across workers and restarts. Leave both unset to keep checkout unavailable. Optionally set `PAYRAKO_CHECKOUT_RETURNS` on the live service to a JSON object mapping each verified merchant UUID to a fixed HTTPS shop URL with no credentials, query or fragment. Validate ownership. This adds a navigation button and never supplies a payment result.
4. Extend the dedicated server API ingress with the four operations below. Keep `/v1/live/checkout` (manager) and `/v1/checkout` ([payer bridge contract](../contracts/0.1.0/checkout.json)) private. On the payer host allow GET /pay, required static assets and POST /pay/session. Preserve Origin, Authorization, Content-Type, X-Payrako-Intent and the [Next.js nonce policy](https://nextjs.org/docs/app/guides/content-security-policy). Disable CDN caching, sensitive logs, analytics, rewrites, automatic retries and third-party injection. Enforce edge request limits. The bridge forwards a bounded request only to the internal service at `http://live:4603`. Protect that network hop and do not expose the development Compose stack.
5. From a personal owner or administrator account, open Developers → Checkout. Set a display name, logo, accent color, light or dark theme, initial language, allowed methods and lifetime (5–30 minutes, default 15). Review both preview sizes. Reauthenticate with password and second factor to publish. A concurrent edit requires a refresh. Branding is pinned to each session. Turning checkout off cancels open sessions. A new revision does not replace the payment policy of an in-flight payment.

## Server contract

Use `Authorization: Bearer <live merchant key>` over HTTPS. An order reference must identify one purchase without personal data. Compute amount and currency on the server, as in the [OWASP transaction authorization guidance](https://cheatsheetseries.owasp.org/cheatsheets/Transaction_Authorization_Cheat_Sheet.html). Never trust client-supplied totals.

| Method and path | Scope | Behaviour |
| --- | --- | --- |
| POST /v1/merchant/checkout-sessions | payments | Send reference, amount and currency as JSON and a stable Idempotency-Key header. |
| GET /v1/merchant/checkout-sessions/{id} | read | Inspect a single session, including paymentId and paymentStatus when submitted. |
| GET /v1/merchant/checkout-sessions | read | Filter by exact reference. Use limit 1–50 and after with nextCursor until null. |
| POST /v1/merchant/checkout-sessions/{id}/cancel | payments | Send `{}`. Cancel an open link. Repeating is safe. A submitted session rejects cancellation. |

```js
import { Payrako } from "@payrako/node"

const client = new Payrako({
  baseUrl: process.env.PAYRAKO_API_URL,
  apiKey: process.env.PAYRAKO_SECRET_KEY
})
const session = await client.checkout.create(
  { reference: order.reference, amount: 100, currency: "XOF" },
  { idempotencyKey: order.checkoutKey }
)
if (session.status === "open" && session.url) {
  await presentToPayer(session.url)
}
const current = await client.checkout.get(session.id)
if (current.paymentId) {
  const payment = await client.payments.get(current.paymentId)
  // Verify the purchase and state before fulfilling it once.
}
```

* References match `^[a-zA-Z0-9][A-Za-z0-9._-]{2,63}$`. Use positive integer XOF units or EUR/USD cents within the merchant limits. Use an idempotency key matching `^[a-zA-Z0-9_:-]{8,128}$`. Node SDK 0.3.0 derives a stable key from the reference if omitted. A different payload with the same key conflicts.
* Persist the order, idempotency key and session ID server-side. After a timeout, retry the same request with the same key. The issuing key can recover the URL for an open session. Reads and lists never return it. Give the entire URL including its fragment only to the intended payer. Anyone with a valid link can view and act on it. Exclude it from logs, chat support transcripts and referral tracking.
* The payer selects a permitted method and explicitly confirms. XOF uses Jèko direct mobile money with a +225 number. EUR and USD use a hosted provider page. The checkout never takes card details. The merchant cannot supply arbitrary HTML, script, redirect URLs or PSP credentials in a session request.
* An open session reserves its order reference across the API, console and checkout. The maximum is 100 open links per merchant. Merchant requests share the API rate limit. Each link permits 30 reads and 8 confirmation attempts per minute. Submission consumes the same daily reservation budget as the payment API. Method availability, grant and limits are checked again before payment.

## Recover and reconcile

`open` can become `expired`, `cancelled` or `submitted`. An open link does not create a PSP charge. After expiry or cancellation confirm that no payment exists before issuing a replacement with a fresh key. Revoking the issuing key or replacing the signing secret invalidates payer access. Explicitly cancel outstanding links if replacing them before expiry.

A submitted session keeps its payment ID. A lost response, cancelled browser navigation, expired link or return to the shop never proves success or failure. Match the ID, reference, currency and amount on the server, process fulfillment idempotently and reconcile [signed events](LIVE-WEBHOOKS.md) with the [payment states](MERCHANT-API.md). Treat checking, pending and unknown as unresolved. An Adyen authorization requires independent capture verification. Avoid new collection attempts for an uncertain result. Continue reading the merchant API after payer access expires.

To stop issuance, disable the merchant's profile and verify the open count. Keep receipt processing and reconciliation running. To roll back application binaries, remove public checkout routes, close or drain all open links and check submitted payments before switching back. Keep the additive tables and history. Restoring a database snapshot over newer financial activity can lose payment records. Use a separate isolated restore to verify backups.
