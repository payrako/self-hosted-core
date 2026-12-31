# Referenced refunds · v1

Refunds return funds through the processor and merchant account that captured the payment. Payrako never collects a new beneficiary, sends a transfer or reroutes a refund. The original collection keeps its status. Read its separate refund balance and history.

For a paid invoice use the [credit note workflow](CREDIT-REFUNDS.md). A linked attempt carries `creditNoteId` in refund reads and signed events. An existing accepted or successful return blocks switching between independent and credit-linked requests on that payment.

## Enable one merchant

1. Back up PostgreSQL, apply migrations [018](../migrations/018.sql) through [023](../migrations/023.sql) and update every live writer and worker before exposing the dashboard or allowing commands. The sandbox process cannot use the live vault. Keep the service and database private.
2. Check ownership, refund permissions and operational limits with the merchant's processor. Connect the original account in Developers → PSP vault. Verify [signed callbacks](LIVE-WEBHOOKS.md), including the events below. Use isolated test credentials and synthetic records when testing. The live connectors expect live responses.
3. Set `PAYRAKO_REFUND_MERCHANTS` on the live process to a comma-separated list of authorized merchant UUIDs. Its default is empty. `PAYRAKO_REFUND_DAILY_LIMIT` defaults to 100 new requests per merchant per UTC day across the console and server keys. Allowed values are integers from 1 to 100000. A failed dispatch still counts. Replays do not. Restart the service with the approved configuration.
4. A merchant owner or administrator with two-factor authentication opens Developers → Refunds → Settings, reviews the merchant and explicitly enables live refunds. Changing settings and submitting a refund require consent, password and a second factor. Saving a stale version fails. Access to the payout or sandbox sections grants no authority here.
5. For machine access, also configure [the merchant API](MERCHANT-API.md), grant `refunds` explicitly and keep `read`. A server can refund without permission to collect. Existing keys gain no write scope. Keep API secrets on the merchant server.

## Processor checks

| Processor | Evidence and behavior |
|---|---|
| [Stripe](https://docs.stripe.com/api/refunds/create) | Resolve the original live Checkout session, payment intent and latest charge. Require the same merchant and attempt, a paid, captured, undisputed charge and exact agreement on currency, capture and previously refunded amount. Send a referenced refund with a stable idempotency key. Enable `refund.created`, `refund.updated` and `refund.failed` on the signed endpoint. Notifications trigger a fresh authenticated read. Pending or unknown attempts are polled, including after restart. If the response was lost, match immutable metadata and charge on a single candidate among the latest 100 refunds. |
| [Adyen](https://docs.adyen.com/online-payments/refund) | Require a verified link and exactly one signed successful `AUTHORISATION` for this payment and amount. Require a matching signed full `CAPTURE` or an automatic Adyen settlement line for the payment. Manual uploads cannot grant eligibility. Configure [Standard webhooks](https://docs.adyen.com/development-resources/webhooks/webhook-types/) for both signals, capture failures, chargebacks, `REFUND`, `REFUND_FAILED` and `REFUNDED_REVERSED`. Capture notifications can require explicit configuration. A link ID cannot serve as a payment PSP reference. HTTP receipt leaves the request pending. Later signed failures and reversals override acceptance. |
| [Jèko direct](https://developer.jeko.africa/docs/payments/api-direct) | No verified referenced refund contract for the direct collection flow. The [escrow API](https://developer.jeko.africa/docs/service_providers/escrow) requires a separate escrow and authority. Direct collections return `refund_unsupported`. |

Older Adyen collections without authenticated evidence remain blocked. A disputable match, chargeback, conflicting report or unaccounted external debit requires review. Keep external refund tools restricted and reconcile activity with the processor. The calculated balance is a snapshot. The provider can still decline a request.

## Server interface

Expose only these additional methods through the HTTPS merchant gateway. Preserve the bearer token and `Idempotency-Key`. Disable caching, request logging and automatic retries. Keep `/v1/live/refunds` on the private personal session bridge. The [OpenAPI file](../contracts/0.1.0/merchant.json) is the wire contract.

| Method | Path | Permission | Purpose |
|---|---|---|---|
| GET | `/v1/merchant/payments/{id}/refund-balance` | read | Original minor units, refunded or accepted, reserved, remaining, reason blocked |
| POST | `/v1/merchant/refunds` | refunds | Reserve and request one refund |
| GET | `/v1/merchant/refunds/{id}` | read | Read current status and revision |
| GET | `/v1/merchant/refunds` | read | Filter by `paymentId` and exact `reference`. Page using `after` and `limit` from 1 to 50, default 20 |

Machine access covers payments created through the merchant API and submitted merchant checkout sessions. Use the payment UUID, including after a checkout link expires. The personal console also covers eligible manually created collections.

```json
{
  "paymentId": "44f2e9cc-ff33-469b-9deb-10ff1924c769",
  "reference": "RET-1048-A",
  "amount": 40,
  "currency": "EUR",
  "reason": "requested_by_customer"
}
```

Use a unique business reference per merchant and return, 3–64 ASCII letters or digits with dots, dashes and underscores allowed after the first character. Use `duplicate` for a duplicate charge. Amounts are positive integer minor units in the original currency. This example requests €0.40. Omit `amount` to request the entire available remainder. For an approved fixed value always send the explicit amount. Keep a durable key per request and retry the exact same fields with that key. The response includes `Idempotency-Replayed`. Reusing a key with changed input, or a reference with another key, returns a conflict. A 200 response represents a recorded request. Inspect `status`.

| Status | Effect on the payment |
|---|---|
| `unknown` | Reserved before dispatch. Also used when dispatch or response cannot be established. |
| `pending` | Reserved while awaiting evidence. No concurrent submission. |
| `accepted` | Adyen accepted the modification. Deduct the amount, monitor for later failure or reversal. |
| `succeeded` | Stripe reports success. Deduct the amount. Bank posting time is separate. |
| `failed` or `reversed` | Release the reservation or prior deduction. Review the failure and recheck eligibility before a new intent. |

## Recovery and merchant events

Do not generate another key after a timeout. Read by reference, then by refund ID. A missing, conflicting or uncertain response leaves the amount reserved. Stripe checks run with increasing delay up to an hour. Administrators can request a fresh read from the journal. For Adyen, check webhook delivery and request replay of the authentic event. Reconcile unresolved attempts with the PSP using the original payment, refund UUID and amount. If the service stopped between commit and dispatch, a matching operation may never exist. Escalate to the operator with those identifiers and retain the reservation until verified. There is no timer-based release, blind resend or manual success button.

To receive `refund.updated`, first upgrade the receiver to `verifyAllMerchantEvents` from @payrako/node 0.4 or an equivalent verifier. Verify a destination under Live reconciliation, then subscribe to that version in Refund settings. Replacement needs a new subscription. Each revision commits with the audit and eligible outbox job. Revision 1 is the reservation even when the PSP returns immediately. Verify the raw signed bytes before parsing, persist each event ID once, and apply only increasing revisions per merchant and refund. Read the current object when a gap appears. Delivery retries can never create a refund. Previous payment and reconciliation verifiers keep their narrower event sets.

Monitor old `unknown` and `pending` rows, failed deliveries and returns after acceptance. To stop submissions, disable the merchant setting or remove operator approval and restart. Keep the schema, vault, readers, verification endpoints and outbound workers available for outstanding operations. Drain opted-in events before rolling back a receiver. Avoid downgrading a writer while refund history or notifications are active. See [ADR 0020](adr/0020-live-refunds.md).

## Refund reconciliation

A provider confirmation and the bank settlement have separate states. Use the refund ID to inspect the active payout and any associated credit note. See the [reconciliation guide](RETURN-RECONCILIATION.md).
