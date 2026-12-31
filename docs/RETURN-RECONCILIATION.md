# Reconcile refunds and credit notes

A merchant needs two answers. Did the processor report the refund, and did the bank receive the payout after that debit? A refund can be confirmed before either statement arrives. Each credit note remains a [billing document](CREDIT-REFUNDS.md). It can exist without any money movement. Settlement Reconciliation reads the original records without changing an invoice, allocating another credit, posting a journal entry or requesting a transfer.

## Operator workflow

1. Apply [migration 024](../migrations/024.sql) after 023. Use the optional live service, an owner or administrator session and an existing merchant PSP account. Leave financial writes disabled where they are unnecessary.
2. Check the [payment fee schedule](BANK-SETTLEMENTS.md). Supply complete statements through [scheduled imports](STATEMENT-SYNC.md) or preview and confirm CSV files. The inputs can arrive in either order.
3. In Reconciliation → Bank payouts → Refunds choose the UTC creation month and currency. The date is the refund attempt date, or issue date for a credit without a refund. Use the PSP filter or exact order, payment, refund, invoice or credit note identifier. History on a refund or on a paid credit note opens the matching row directly. Evidence can come from another month.
4. Open References to inspect identifiers. Open View payout to examine all gross amounts, fees, returned funds, discrepancies and the bank association. The detail CSV appends `refund_reference`, `refund_id`, `refund_status`, `credit_note_id` and `credit_note_number`. Repeated payout totals describe one batch.
5. Resolve mismatches using verified records from the merchant account. Withdraw incorrect imports and reimport a complete corrected statement. Keep existing case history. A late reversal, duplicate, withdrawal, source amendment or tariff correction changes the next projection.

## Supplying evidence

* **Stripe**. Use the [itemized payout reconciliation report](https://docs.stripe.com/reports/report-types/payout-reconciliation). Include `source_id` on refund rows and `charge_id` when available. The [balance transaction source](https://docs.stripe.com/api/balance_transactions/object) supplies the refund identifier in scheduled reads. The transaction ID identifies the statement row. An unexpanded refund source may need read access to the refund and charge.
* **Adyen**. In the [Settlement details report](https://docs.adyen.com/reporting/settlement-reconciliation/transaction-level/settlement-details-report/) retain `Modification Reference` for the refund, `Psp Reference` for the original payment and `Merchant Reference` for the merchant collection. Use `Refunded` records with the payout batch.
* **Payrako CSV or payout feed**. Append `refund_reference` to identify a Payrako refund by its UUID or the PSP's refund ID. The optional `original_reference` identifies the original PSP charge. Keep `payment_reference` for the original collection. If payment metadata is absent, only an exact refund on the same account can supply the parent. A contradictory payment stays unresolved. Leave refund fields blank for other types.
* **Bank**. The [bank format](BANK-SETTLEMENTS.md) and existing bank readers supply posted positive credits. Match the transfer reference on the complete, positive net payout. Individual bank debits, negative or zero batches, split deposits, FX and bank fees outside the supported model require separate review. Jèko does not expose a Payrako refund workflow here. A generic statement cannot initiate or manufacture one.

The following illustrative EUR payout nets a 3.00 refund against a payment of 8.40, assuming a zero tariff. Replace the UUIDs and references with actual identifiers in an authorized environment.

```csv
payout_id,paid_on,currency,transfer_reference,paid_amount,line_id,kind,payment_reference,gross,fee,net,refund_reference,original_reference
PO-4071,2026-12-30,EUR,TR-4071,5.40,L-1,payment,30a1f87c-69cc-472c-960f-a3529252b701,8.40,0,8.40,,
PO-4071,2026-12-30,EUR,TR-4071,5.40,L-2,refund,30a1f87c-69cc-472c-960f-a3529252b701,-3.00,0,-3.00,500c3c83-f674-45a8-8863-6652c7a35efa,ch_example
```

```csv
entry_id,booked_on,currency,amount,reference
BANK-4071,2027-01-02,EUR,5.40,TR-4071
```

Old files still parse. A row without an exact refund reference cannot establish a match, even if a single amount looks plausible. Historical data is never assigned by inference. Replaying amended identifiers on an existing payout triggers the source conflict path. Investigate and replace the original import if appropriate.

## Interpretation and actions

| Status | Evidence | Next action |
| --- | --- | --- |
| `document_only` | Credit note with no linked refund, including pre-payment reductions | Check its accounting purpose. No cash movement is assumed. |
| `awaiting_provider` | Pending or unknown, no debit identified | Check the original provider response. |
| `awaiting_statement` | Succeeded or accepted, no debit identified | Check the reporting window, account and refund ID. |
| `awaiting_bank` | Valid batch, only the bank credit is missing | Wait for the credit or investigate the transfer. |
| `matched` | Unique debit and all payment, document, batch and bank controls pass | Retain the evidence and monitor for later changes. |
| `review` | Conflicting evidence | Inspect `issues` and the original batch. |
| `failed` or `reversed` | Terminal attempt with no matching debit | Check funds and any subsequent attempts on the same note. |

For `review` the refund-specific issues are `refund_unknown`, `refund_duplicate`, `refund_payment`, `refund_state`, `refund_amount` and `refund_credit`. A discrepancy elsewhere in the same payout can also prevent verification. Duplicate debits do not select an arbitrary payout. An explicit bank association is visible as `manual` and keeps amount and currency checks. An accepted Adyen refund can still be reversed. Never treat any of these states as permission to retry a financial operation.

## Merchant API and monitoring

Issue a dedicated server key with `read` and `reconciliation` in a merchant with its API enabled. Existing keys receive no new rights. The [merchant contract](../contracts/0.1.0/merchant.json) exposes `GET /v1/merchant/refund-reconciliations`. Supply optional UUID filters `refundId`, `paymentId`, `invoiceId`, `creditNoteId` together, `limit` from 1 through 20 and `after` from `nextCursor`. The result is `{ data, nextCursor }` in descending creation order. Each attempt appears separately, including failed retries. A first attempt replaces the standalone document row and its original cursor remains usable. Refresh the first page to see newly created attempts.

Only API-originated collections and documents for the authorized tenant are eligible. The response excludes the bank entry ID, raw statements, credentials and payer details. The console has a separate personal-session read in [live settlements](../contracts/0.1.0/live.json) with `action=history` and `section=refunds`. Amounts are integers in minor units. `settlement.debit` is positive, `settlement.net` and `settlement.bank.amount` describe the entire batch. Count bank amounts once per `payoutId`. SDK 0.10.0 exposes `client.reconciliation.get(refundId)` and `client.reconciliation.list(filters)`.

Payout anomalies follow existing [case policies](DISCREPANCIES.md). To track outstanding refunds without a statement, enable `watchRefunds` in case settings. It starts off. After the grace period measured from the attempt, the scanner flags `refund_missing`, `refund_unresolved` or `refund_unsettled` for the latest failed or reversed attempt linked to a note. The latter clears when superseded. Missing-debit cases close when the statement arrives. Payout issues are tracked on the payout. Turning the option off stops new refund cases and existing cases still follow their evidence. Update signed reconciliation webhook consumers to accept `kind=refund` before enabling. Existing alert delivery settings still apply.

See [ADR 0026](adr/0026-refund-reconciliation.md) for rollout and rollback.
