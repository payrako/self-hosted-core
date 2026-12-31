# Live disputes and chargebacks

A dispute belongs to one confirmed collection at the merchant’s original PSP account. The issuer or the scheme decides the outcome. Payrako can relay a response on behalf of the merchant. It never receives the money. A chargeback, its reversal and a refund have separate lifecycles. See the [decision record](adr/0021-live-disputes.md) and [refund controls](REFUNDS.md).

## Enable in stages

1. Back up the database and keyrings. Apply [019](../migrations/019.sql) before upgrading all live writers, workers and the dashboard. Keep the old sandbox API separate. Avoid mixed live binaries because older refund workers cannot see dispute holds.
2. Verify the account binding and configure [signed inbound webhooks](LIVE-WEBHOOKS.md) for each merchant. Use an isolated test integration to verify the events and capabilities detailed below. The credential connection check alone does not certify dispute permissions. Start without response grants. Tracking begins with valid notifications. There is no historical import. Reconcile any pre-existing cases in the PSP console before allowing refunds.
3. On the private live service set `PAYRAKO_DISPUTE_MERCHANTS` to the comma-separated UUIDs approved for real responses. Empty by default. In **Developers → Disputes → Settings**, an owner or administrator with two-factor authentication enables responses and confirms with their password and second factor. Delivery of signed updates is independently opt-in. Disable responses to stop new submissions while preserving observation and delivery.
4. Machine access additionally requires [merchant API configuration](MERCHANT-API.md) and a live key with `read` and `disputes`. This scope allows reading and responding to cases on merchant API collections, including submitted checkout payments. Grant it only to a trusted server with its own approval controls. Payment and refund grants confer no dispute permissions. The dashboard also covers manager-created collections. Preserve the merchant and person checks on every operation.
5. Allowlist the four merchant routes below over HTTPS. Keep the private live management surface internal. Preserve authorization and idempotency headers, allow up to 4300 KiB JSON on response paths only, set edge timeouts above the connector budget and enforce rate limits. Disable request body capture across proxies, telemetry and error reporting. Run provider-specific acceptance tests in a controlled environment before activation. Local tests use signed fixtures with no real transfers.

## Processor prerequisites

| Processor | Verified association and supported response |
| --- | --- |
| [Stripe Checkout](https://docs.stripe.com/api/disputes/retrieve) | Subscribe to `charge.dispute.created`, `.updated`, `.closed`, `.funds_withdrawn` and `.funds_reinstated` with the full `charge.dispute` prefix. Allow dispute read/write, charge and Checkout Session reads, plus [file uploads](https://docs.stripe.com/api/files/create) for attachments. Verify the live charge, intent, unique paid Checkout Session, original attempt, account, currency and capture. Payrako [submits evidence](https://docs.stripe.com/api/disputes/update) once or [closes a formal dispute](https://docs.stripe.com/api/disputes/close). An inquiry cannot be accepted. Existing staged evidence, prior submission, or an unverified or elapsed response deadline prevents another response. |
| [Adyen Pay by Link](https://docs.adyen.com/risk-management/disputes-api/) | Enable the API dispute management role and Standard HMAC [dispute notifications](https://docs.adyen.com/risk-management/disputes-api/dispute-notifications/). Include `originalReference` for chargeback reversals and second chargebacks. Retain successful signed `AUTHORISATION` notifications. Payrako requires a unique original payment on that merchant account. Retrieve applicable reasons, upload required documents and recheck satisfaction before defending. Accept only a formal chargeback. Check scheme deadlines in Adyen. Standard HMAC does not authenticate additional data such as a deadline. |
| [Jèko direct](https://developer.jeko.africa/docs/payments/api-direct) | No verified dispute response contract for this flow. Handle any dispute directly with the processor. |

The current hosted flows support EUR and USD. Amounts are integer minor units. The disputed amount can be smaller than the payment. Unmatched notifications wait for authoritative evidence. Monitor the unmatched count, inspect the processor console and restore the original webhook or account if needed. Never attach a case solely by order name or amount.

## Merchant API

All routes require bearer authentication on the live service. See [OpenAPI](../contracts/0.1.0/merchant.json) and the [Node SDK](https://github.com/payrako/self-hosted-sdk-js).

| Route | Result |
| --- | --- |
| `GET /v1/merchant/disputes` | Page of cases, newest first. Optional `status`, `provider`, `paymentId`, `limit` from 1 to 50 and `after` from `nextCursor`. |
| `GET /v1/merchant/disputes/{id}` | Latest state and up to 100 revisions in reverse order. |
| `GET /v1/merchant/disputes/{id}/requirements` | Fresh revision, acceptance eligibility, text support, PDF byte limit, applicable reasons and document requirements. Requires responses enabled and an actionable case. |
| `POST /v1/merchant/disputes/{id}/respond` | Provide `Idempotency-Key` and the reviewed revision. Returns the current case, including `response`. A successful HTTP request alone does not confirm submission or a win. |

```json
{
  "action": "defend",
  "revision": 1,
  "consent": true,
  "reasonCode": "evidence",
  "message": "The signed delivery receipt confirms fulfillment."
}
```

The example is a Stripe statement. For an attachment use `documents` containing objects with the PSP type code in `type` and canonical Base64 in `content` without data URL prefixes. Stripe accepts one `uncategorized_file` and/or text of up to 4000 characters. Adyen uses the returned document type codes. Provide missing required types and use existing documents when the strategy is satisfied. Repeated files for one type require `OneOrMore`. Payrako accepts PDF or JPEG, up to six files and 3 MiB total decoded. Adyen PDFs are capped at 2,000,000 bytes. Observe stricter scheme requirements separately. Submit only necessary, redacted evidence from a trusted source. The file signature check does not scan contents for malware or sensitive information. Payrako keeps evidence transiently in memory. A provider may retain uploaded files even if final submission fails.

Only after explicit approval, acceptance uses `{"action":"accept","revision":1,"consent":true}` without evidence. Acceptance can permanently forfeit the right to defend. Never send a separate refund to resolve the same debit.

## Operations and recovery

* Use a stable, unique key per approved response. If the HTTP result is lost, read the case. Repeating the identical body and key returns the current case after reservation. Changed input with that key conflicts. A stale revision requires reading the case and its requirements again.
* `response` is `none`, `unknown`, `sent` or `failed`. A committed reservation begins in `unknown`. Ambiguous sends remain blocked, including a crash between reservation and the PSP call. Confirm directly with the provider and wait for signed updates. Do not force a database retry. For definite rejection, review any uploaded documents and use a new approval, revision and key. `sent` describes transmission, not adjudication.
* `status` follows the case. `inquiry` and `needs_response` may require action. `under_review` awaits the PSP. `reversed` is provisional on Adyen. A second chargeback can still produce `lost`. `accepted`, `closed`, `review` and `lost` retain conservative refund holds. Only `won` can lift this hold. Other settlement, capture, refund or provider checks may still block. Review the processor’s records whenever status is ambiguous.
* `funds` reports signed principal movement separately as `unreported`, `withdrawn` or `reinstated`. These observations are not a bank statement. Continue settlement reconciliation for actual credits, debits and fees.
* Verify a merchant destination before subscribing to `dispute.updated`. Validate the exact signed bytes with `verifyMerchantWebhook` from @payrako/node 0.5.0, acknowledge verified events promptly and deduplicate by event ID. Keep the highest revision per case. Events contain no evidence, PSP reference, reason or private link. Re-enable after destination replacement.
* Watch unmatched notifications, overdue responses, unresolved sends, webhook failures and stale reads. Evaluate deadlines in the PSP console even if the 48-hour counter is zero. On rollback, stop new responses and refunds, drain workers and deliveries, preserve every 019 table and keyring, and reconcile outstanding cases before resuming. Keep a compatible webhook receiver until queued events have drained.
