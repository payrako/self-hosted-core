# Bank payouts and fees

The settlement context reconciles imported evidence for the selected merchant in the optional live service. The input is a processor payout statement and an independent bank credit statement. Evidence may come from a manual file or [automatic statement sync](STATEMENT-SYNC.md). Both use the same validation and reconciliation rules. Neither initiates a transfer or changes collection status. Sandbox operations are outside this ledger.

Apply [migration 011](../migrations/011.sql) after 010 then [012](../migrations/012.sql), [013](../migrations/013.sql), [014](../migrations/014.sql) and [015](../migrations/015.sql) for the current live service. Upgrade the live service before the dashboard. Sign in with an individual owner or administrator account, choose a merchant and open **Reconciliation → Bank payouts**. To roll back, stop writes, retain these tables and the keyrings, and restore the previous application images. Back up evidence with the database.

## Run a reconciliation

1. Under **Rates**, select the original provider account, currency and effective date. Enter a percentage with up to two decimals and a fixed amount in major currency units. A zero rate must be explicit. Adding a historical rate changes the comparison on affected payouts.
2. Choose **Import statement**. Choose one format and, for PSP statements, the account. Upload a CSV or paste text. Inspect the preview, including totals by currency and unknown payments. Confirm with password and MFA where enabled. Bank statements can arrive first.
3. Under **Payouts** select the payout month and currency. The PSP filter applies to the payout summary and list. Exact reference search narrows the list only. **Bank credits** uses the bank booking month. **Unallocated** shows confirmed collections by UTC creation month without an active payment allocation. No balance mixes currencies. A credit flagged as amended or reversed is excluded from the received total. Original evidence remains visible for review.
4. Open a payout. Compare contract and reported fees per payment, net line amounts, payout total and credit. Export the full detail even when the screen is paginated. Columns ending in `_minor` use minor units. Repeated payout totals in that CSV must be counted once per payout.
5. Resolve discrepancies against the original statements. An unavailable bank reference can be linked to a free credit with an identical amount and currency. Search by exact bank entry ID when it is outside the first 25 closest dates. Record a reason for linking or unlinking. An explicit link accepts the booking date and keeps the other controls active.
6. To correct a file, unlink any manual pairs, withdraw the import with a reason under **Imports**, and preview the complete replacement. Withdrawal is atomic and retains evidence and history. Repeated submissions of an active normalized file are idempotent. Retired evidence invalidates its previous preview. Correct an erroneous rate by withdrawing it, then add the replacement. The latest earlier active rate applies again during correction.

## CSV contract

Use UTF-8, optional BOM, comma or semicolon separator, a unique header row and complete batches. Maximum 256 KiB, 1,500 records, 100 payouts, 120 columns and a CSV parser record limit of 16,384. Split larger files between complete payouts. A repeated active bank entry ID, payout ID, processor line ID or payment allocation rejects the new statement as a unit. Remove customer data, card numbers, IBANs and any columns you do not need. Payrako stores normalized entries, identifiers, a digest and audit events. Raw CSV and credentials are excluded from logs and database evidence.

Dates use YYYY-MM-DD in 2000–2099. Amounts use major units, a leading minus where needed, no thousands separators, up to ten whole digits and a decimal point or comma. Quote decimal commas in comma-separated files. Use whole XOF or up to two decimals for EUR and USD. IDs must start with an ASCII alphanumeric character and contain only ASCII letters, digits and `_.:/-`, up to 128 characters. Use opaque identifiers, with stable bank account prefixes if entry IDs are account-local. Reference matching is exact and case-sensitive.

### Bank credits

```csv
entry_id,booked_on,currency,amount,reference
BANK-29,2026-12-29,XOF,98,TR-12
```

Import only positive posted credits. Use the exact processor transfer reference in `reference`, or leave it empty for manual review. Each `entry_id` must be stable across exports for a merchant. A booking narrative alone is insufficient.

### Payrako format for Jèko and other accounts

```csv
payout_id,paid_on,currency,transfer_reference,paid_amount,line_id,kind,payment_reference,gross,fee,net
P-12,2026-12-28,XOF,TR-12,98,L-1,payment,order:CMD-1042,100,2,98
```

Repeat the same payout date, currency, reference and positive paid amount on every line of a payout. Reference a collection by Payrako UUID, exact collection reference or `order:` followed by the merchant order ID. The account, merchant and provider must match. For [Jèko](https://developer.jeko.africa/docs/payments/integration), prepare this format from the merchant settlement detail and use XOF in whole francs. A native Jèko settlement export schema has not been verified.

| Kind | Gross and fee |
| --- | --- |
| `payment` | Positive gross. Positive fees reduce net. |
| `refund` / `chargeback` | Negative gross. Reference the original payment. Combined returns cannot exceed the confirmed collection. |
| `fee` | Zero gross and a non-zero signed fee. |
| `adjustment` | Signed gross. Requires investigation. |

Compute `net = gross − fee` on every line. The payout is gross payments plus other signed gross amounts minus all fees. A return of a fee uses a negative fee. Only positive net payouts are supported. Negative settlements, FX, split bank transfers and grouped credits need independent review.

### Stripe

Use an [itemized automatic payout reconciliation report](https://docs.stripe.com/reports/payout-reconciliation). Select these columns and include [PaymentIntent metadata](https://docs.stripe.com/reports/metadata) for matching.

```csv
automatic_payout_id,automatic_payout_effective_at,balance_transaction_id,currency,reporting_category,gross,fee,net,payment_metadata[payrako_id],payment_metadata[payrako_account],trace_id
```

The last three columns are optional. New Checkout sessions [pass metadata to the PaymentIntent](https://docs.stripe.com/metadata). Missing payment IDs remain unresolved. For older payments use the Payrako format with verified references. The adapter accepts `charge`, `refund`, `dispute`, `fee` and `adjustment`. It uses the effective date in the export, the sum of line nets as the payout total and the unique nonempty `trace_id` when available, otherwise `automatic_payout_id`. Verify report completeness with the PSP because this format has no independent total. Reject conflicting trace IDs. Use the Payrako format for other supported lines once qualified.

### Adyen

Use a [Settlement details report](https://docs.adyen.com/reporting/settlement-reconciliation/transaction-level/settlement-details-report) from one merchant account. Select the settlement batch number, references and the fee columns for your contract.

```csv
Merchant Account,Batch Number,Type,Modification Reference,Creation Date,Net Currency,Net Debit (NC),Net Credit (NC),Gross Currency,Gross Credit (GC),Gross Debit (GC),Commission (NC),Markup (NC),Scheme Fees (NC),Interchange (NC),Merchant Reference,Psp Reference
```

Each batch requires exactly one `MerchantPayout` with a positive net debit and a `TX…XT` transfer reference. The other supported types are `Settled`, `Refunded`, `Chargeback` and `Fee`. Use the modification reference or PSP reference as line ID, and merchant reference as collection ID. The adapter adds markup, scheme fees and interchange when commission is absent. Supply settlement and gross amounts in one currency.

## Controls and operation

* **Matched** requires all checks to pass. **Pending** means only the credit is missing. All other differences require review. A linked credit can still be incorrect. The monthly progress counts associations in the selected currency, including ones under review.
* Match across statement months by unique transfer reference on both sides. No automatic association by amount alone. Check the amount, currency and an inclusive window of three days before to fourteen days after the payout. A second reference can invalidate an earlier automatic match. Manual links reserve both entries.
* For each payment, round `gross_minor × bps / 10000` half up, then add the fixed fee in minor units. Select the latest active schedule effective on the payout date per merchant, provider account and currency. Opposite errors never cancel the individual alerts. Additional fees outside payment pricing and adjustments require review. Tiered pricing, tax rules, and card-specific schedules are outside this model.
* Data is evaluated on read. A later confirmation of an already associated collection updates the report. An unresolved reference at import requires reimport after correction. No new collection is dispatched.
* [Live API contract](../contracts/0.1.0/live.json) · `POST /v1/live/settlements`. Use a personal session with `Payrako-Merchant` and `Payrako-Person`. Reads use `history` or `detail`. A `preview` returns a digest to submit with the same file for `import`. Write commands `rate`, `link`, `retire` and `import` require fresh confirmation. A null credit unlinks an explicit pair. IDs are scoped to the merchant. The append-only audit records the actor, target, action, time and correction reason.
* Keep the [settlement context](../src/modules/settlements/CONTEXT.md) isolated from PSP dispatch and the ordinary sandbox. Check migrations, the [architecture decision](adr/0013-bank-settlements.md), and both `test/settlements.mjs` and `test/live.mjs` when extending formats. Verify a redacted representative export against its bank counterpart before relying on a new format.

The [case inbox](DISCREPANCIES.md) reuses these calculations and can alert on changes. Accepting an exception preserves every original statement, association and variance.

## Refund reconciliation

Keep the original payment reference. Add optional `refund_reference` and `original_reference` columns to the standard file. Use an exact refund identifier for each debit to verify the refund and credit note. The original account and payout controls still apply. See the [reconciliation guide](RETURN-RECONCILIATION.md).
