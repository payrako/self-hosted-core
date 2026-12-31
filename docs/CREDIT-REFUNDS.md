# Credit note refunds

A merchant can return the entire gross of a post-payment credit to the payment that funded its invoice. For a partial refund, issue a credit for the selected line amounts. An invoice may have multiple notes. A successful API response identifies the document and reservation. Check the refund status separately before confirming a return to the customer.

## Enablement

1. Pause writers and schedulers. Back up the database and rehearse [023](../migrations/023.sql) after 022. Upgrade all processes and clients together. Existing notes stay unlinked, old commands keep their behavior and historical documents trigger no processing.
2. Follow the [billing](BILLING.md), [fiscal](FISCAL.md) and [refund](REFUNDS.md) procedures. Keep the live allowlists closed outside approved merchants. Both `PAYRAKO_BILLING_MERCHANTS` and `PAYRAKO_REFUND_MERCHANTS` and their merchant settings must allow new requests. Existing daily limits, pauses, collection ownership, capture checks, vault version, disputed payment holds and webhook subscriptions apply.
3. Console owners and administrators review the paid invoice, prior settlement, amount, merchant and original processor in Developers → Billing. Select **Refund automatically** when issuing a note or refund a reviewed, outstanding note later. Confirm with password, second factor and explicit consent.
4. Server keys require `read`, `billing`, `fiscal` and `refunds`, with the [merchant API](MERCHANT-API.md) enabled. Machine access is restricted to API-originated business. Use `subscriptions` separately for enrollment or a before-payment change. Keep keys off the storefront.

## Commands

Use `POST /v1/merchant/billing` with the same bearer key and one durable `Idempotency-Key` per approved request. Read `GET /v1/merchant/billing/invoices/{id}` first. Verify `invoice.credited` (default 0), each line's `remaining`, all prior notes, the processor ledger and `refundEligibility`. Eligibility is indicative and rechecked on submission.

For a paid invoice with no previous credit, return 300 minor units of line 1. Substitute your invoice ID.

```json
{
  "action": "credit",
  "input": {
    "invoiceId": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    "expectedCredited": 0,
    "kind": "after_payment",
    "reason": "Item returned",
    "lines": [{ "line": 1, "amount": 300 }],
    "refund": true
  }
}
```

Omit `refund` for an accounting document alone. A `before_payment` credit reduces the amount to collect and cannot request a refund. Resolve proration conflicts before correcting a paid invoice. The original payment amount must match the invoice less any pre-payment credits. The server derives the destination, account, currency and amount. Never pass a destination or use an independent payment refund to settle a linked note.

For a **different**, previously issued and unpaid credit note on a paid invoice, use the reviewed total and currency. Check there was no settlement outside Payrako.

```json
{
  "action": "refundCredit",
  "input": {
    "invoiceId": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    "noteId": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    "expectedAmount": 540,
    "currency": "EUR"
  }
}
```

Node 0.9.0 exposes `billing.issueCreditNote`, `billing.refundCreditNote` and `billing.getCreditNote`. Read `creditNote.refunds` in attempt order. Each attempt has its own ID and `creditNoteId`. Existing signed `refund.updated` deliveries include that link when present. Verify signatures, deduplicate on event ID and use `GET /v1/merchant/refunds/{id}` to resolve late events. Checkout shows only the latest `refundStatus` in addition to its existing document data. Invoice, credit number, tax breakdown and PDF stay unchanged through settlement.

## Recovery

| Observation | Action |
| --- | --- |
| Lost client response | Reuse exactly the same command and key or read the existing note. Never issue a replacement note to retry payment. |
| `unknown` or `pending` | Funds remain reserved. Let Stripe lookup or signed Adyen notifications reconcile. If a process stopped between reservation and dispatch, compare the provider ledger and reference with the refund ID and escalate unresolved reservations. No blind resubmission. |
| `accepted` | Adyen acceptance consumes the amount and can be reversed. Monitor subsequent signed evidence. |
| `succeeded` | Reconcile the recorded amount with settlement. No new attempt is eligible. |
| `failed` or `reversed` | Verify the processor record and renewed balance. Authorize `refundCredit` on the **same** note with a new key and `retryOf` equal to the last attempt ID. Maximum ten attempts per note. |
| `refund_review` or `otherFlow` | Resolve disputes, external movements or mismatches with the merchant. After a successful partial return, continue only through the same workflow on that payment. Never switch entry points to escape a hold. |
| `stale_version`, `credit_refund_conflict` or `credit_not_paid` | Reload and compare the invoice, credit history, capture and previous attempt before taking another decision. |

The processor [requirements and delivery rules](REFUNDS.md) apply. Stripe needs a verified captured charge. Adyen needs original payment and capture evidence. Jèko direct has no supported referenced refund here. An unsupported processor can still have an accounting note. Never substitute a transfer or use another processor.

If verification or reservation fails, a combined command creates no note. A provider refusal after commit leaves the numbered document and failed attempt in place. To pause, close writes and preserve signed callbacks, reconciliation, all records and keys. After the first linked write use a compatible forward recovery. Verify with the isolated core suite and deploy scenario `live credit refunds`. See [ADR 0025](adr/0025-credit-refunds.md).

## Refund reconciliation

Use the credit note ID to inspect each attempt separately. A note without an attempt has no expected bank debit. See the [reconciliation guide](RETURN-RECONCILIATION.md).
