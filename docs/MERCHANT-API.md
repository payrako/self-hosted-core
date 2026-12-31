# Merchant payments · v1

The [server contract](../contracts/0.1.0/merchant.json) supports one-off merchant-owned collections, [referenced refunds](REFUNDS.md), [credit note refunds](CREDIT-REFUNDS.md), [disputes](DISPUTES.md), [subscriptions](SUBSCRIPTIONS.md) and [billing](BILLING.md). The provider receives and settles funds directly under the merchant's account. The [console contract](../contracts/0.1.0/live.json) manages grants separately. The sandbox server never accepts a live key. The live process starts with **no approved merchants**.

## Operator setup

1. Complete production identity, MFA, data and network isolation, logging redaction, backup, provider and legal review before admitting merchants. The local Compose topology shares PostgreSQL and the personal identity service with the development sandbox. Never expose it as a production deployment.
2. Apply migrations through [023](../migrations/023.sql) before switching the live service and dashboard. Keep the existing independent keyrings. Provision `PAYRAKO_API_INTENT_KEY` through the secret manager in the live process as 32 random bytes encoded as 64 lowercase hexadecimal characters. Keep it independent of the checkout and vault secrets. Preserve this stable key across replicas, restarts and restores. Changing it causes existing payment retries to fail the intent check. It is not a merchant credential.
3. Set `PAYRAKO_API_MERCHANTS` on that process to the comma-separated list of approved merchant UUIDs. Empty disables all machine access. Only add a merchant after verifying ownership, authorized use and the provider account. Invalid entries or an absent intent key with a nonempty list prevent startup. Restart with the approved configuration. This does not create keys, connect a PSP or make a charge.
4. Optional operator ceilings are `PAYRAKO_API_DAILY_LIMIT` (100 API reservations per UTC day), `PAYRAKO_LIVE_LIMIT` (1,000 XOF per direct payment) and `PAYRAKO_HOSTED_LIMIT` (1,000 EUR or USD cents per link). Owners and admins can lower the effective caps in the console. All keys of a merchant share the limits, including 120 authenticated calls per minute. Set additional admission and network limits at the gateway.
5. For a payment-only installation route **only** GET and POST on `/v1/merchant/payments` and GET on `/v1/merchant/payments/{id}` from a dedicated HTTPS API origin to the private live service on port 4603. Preserve Authorization and Idempotency-Key. Disable caching, body/header logging, automatic retries and request transformation. Set a timeout above the hosted preflight and collection budget. For [merchant checkout](CHECKOUT.md) additionally allow the four documented checkout-session operations after migration 017. For [live refunds](REFUNDS.md) additionally allow only the four documented refund operations after migration 018. Deny all other paths on this origin. Keep the dashboard, personal commands and database private. [PSP receipts and merchant webhooks](LIVE-WEBHOOKS.md) have their own ingress and authorization.

For disputes enable only the routes in the [dispute runbook](DISPUTES.md). Require a separate disputes grant and operator approval for responses. Keep the higher evidence body limit confined to response submissions.

## Merchant setup

Use a personal owner or administrator session. Enable two-factor authentication in Settings. In Developers → Live API, choose **Create live key**. Start with read access. Add Payments only for servers authorized to create real payments. Refunds is a separate permission for approved merchants and requires explicit enablement. Reauthenticate and acknowledge the grant. Save the one-time value directly in your server secret manager. Never copy it into browser code, analytics, mobile apps or URLs.

Keys expire in 1–365 days. Edit permissions or rotate the key with immediate retirement or a 15-minute overlap. Confirm the new server works before the overlap ends. Revoke a compromised key immediately. A suspended or unlisted merchant can still revoke keys. API credentials never grant administration, PSP configuration or routing publication. Subscriptions, billing, refunds and disputes each require their own grant. Do not share them with the payer.

For direct XOF, configure the [Jèko store](LIVE-COLLECTIONS.md). For EUR or USD, configure [hosted accounts](HOSTED-COLLECTIONS.md) and publish a [live routing policy](LIVE-ROUTING.md). Validate the merchant receiver with a signed test. Start with the read endpoint. All examples assume a trusted operator-supplied HTTPS origin and a server environment variable.

```sh
curl "$PAYRAKO_API_URL/v1/merchant/payments?limit=10" \
  -H "Authorization: Bearer $PAYRAKO_SECRET_KEY"
```

## Create and recover

POST accepts uncompressed JSON up to 8 KiB. Send `Authorization: Bearer prk_live_…` and an `Idempotency-Key` of 8–128 letters, digits, underscores, colons or hyphens. Do not send a merchant or personal selector. Persist a unique non-personal order reference, the idempotency key and the exact input securely before the first call. Use a single reference for one intended collection across the console and all API keys.

| Rail | Example body |
| --- | --- |
| Direct XOF, integer francs | `{"reference":"ORDER-123","amount":100,"currency":"XOF","paymentMethod":"wave","customer":{"phone":"<IVORIAN_NUMBER>"}}` |
| Hosted, integer cents | `{"reference":"ORDER-456","amount":500,"currency":"EUR","paymentMethod":"hosted"}` |

Direct collection accepts wave, orange, djamo, mtn and moov with a consented Ivorian number beginning with +225 or 225. Hosted collection also supports USD and rejects payer details. No URL, arbitrary provider, card number, scenario or merchant ID can be supplied. Payment links and credentials must stay out of application logs.

HTTP 200 returns the current resource. A replay sets `Idempotency-Replayed: true`. Only a successful write or a matching replay may include a temporary `nextAction` for the payer (redirect or USSD). A hidden link may still work at the processor. Allow the payer to finish and check the authoritative state. Never treat a browser return as proof.

* `checking` means the router is performing a read-only preflight. `unavailable` means the preflight closed or expired without a financial reservation. After review a new idempotency key can start a fresh preflight with the same order if no collection owns it.
* `pending` and `unknown` can still settle. Keep the original order, recover the request, and use the original PSP to reconcile. A timeout never authorizes a new charge.
* `authorized` is an Adyen authorization. Check capture with the PSP. Existing v1 payment webhooks retain their historical `payment.confirmed` naming for Adyen. Read the API payment by ID before relying on that event. `confirmed` records Jèko or Stripe confirmation. Bank settlement requires separate evidence.
* `rejected` or `declined` require investigation. A committed collection keeps its reference. Never retry another PSP on an uncertain result.

GET `/v1/merchant/payments/{id}` and GET `/v1/merchant/payments` return only the authenticated merchant's API payments, including submitted checkout payments, without action links. Filter by exact `reference` and page with `limit` (1–50, default 20) and `after` (the last `nextCursor`). Stop at null. Personal console payments remain in the existing live monitor.

Errors include `code` and `requestId`. Correct a 400, 413 or 415 before resubmitting. Check credentials on 401 and grants, merchant admission or pauses on 403. A 404 never discloses another merchant's order. On 409 inspect the conflict, including changed intent, reference already used, caps exceeded or absent routing. A 429 can mean a transient rate limit or an exhausted daily budget. After a transport failure or 5xx recover with the original key and payload. Never generate a replacement reference in a retry loop.

## Operations

Use **Manage limits** to pause new API admissions while retaining reads, matching replays and reconciliation. A reserved request can still reach the provider. Manual console operations are independent. For a full stop, close ingress, pause merchants, revoke keys and inspect outstanding collections before stopping services. Observe rates of 401/403, 409, 429 and 5xx, expired preflights, unknown requests and unacknowledged webhooks by merchant. Correlate using the request ID and collection ID without capturing personal data.

For rollback, block new admissions and drain calls first. Back up the ledger and all key generations separately, preserve the additive schema and API records, restore the previously verified images and reconcile provider activity before reopening. An older service does not offer the new routes. Do not downgrade while clients depend on them. See [ADR 0018](adr/0018-merchant-api.md).

## Subscription clients

Authorize `GET` and `POST /v1/merchant/subscriptions`, `GET /v1/merchant/subscriptions/{id}` and `POST /v1/merchant/subscriptions/{id}/change` only for the separate `subscriptions` permission. Apply the same rate limiting and HTTPS requirements as for payments. Both mutation endpoints require idempotency. The signed payer URL is a separate capability. Do not use your API key on it. Use [the recurring payment guide](SUBSCRIPTIONS.md) for PSP prerequisites, consent, stopping renewals and signed event processing.

## Catalog and invoices

The [billing guide](BILLING.md) specifies the command and read APIs under `/v1/merchant/billing`. Require the explicit `billing` grant. Agreements and pricing proposals also require `subscriptions`. Publishing a tax rule or issuing an accounting credit requires the additional `fiscal` scope. Reducing an unpaid invoice also requires `subscriptions`. See [fiscal documents](FISCAL.md). Preserve `Idempotency-Key` on the write route. Disable logging and caching on all invoice and checkout paths.

## Refund reconciliation

GET `/v1/merchant/refund-reconciliations` uses a dedicated `read` and `reconciliation` key. SDK 0.10.0 exposes the read-only lookup and paginated history. See the [reconciliation guide](RETURN-RECONCILIATION.md).
