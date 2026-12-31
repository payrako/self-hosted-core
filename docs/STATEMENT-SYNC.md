# Automatic statement synchronization

Use **Reconciliation → Bank payouts → Sync sources** with an individual merchant owner or administrator account. This feature reads independent bank credits and processor payouts into the [settlement ledger](BANK-SETTLEMENTS.md). A scheduled read cannot charge, refund, create a payout or change collection status. It can save financial evidence as soon as a source is enabled. The demo login and merchant API keys cannot access this control plane.

## Connect one stream

1. Upgrade through [migration 015](../migrations/015.sql) with a database and keyring backup. Start the optional live service before the dashboard. The standard sandbox needs no reporting secrets and the migration creates no authorizations.
2. Select the merchant. For a PSP, first connect its original merchant account in the live vault. Prepare a separate reporting credential with the narrowest available access. Never enter credentials for collecting payments in a gateway field.
3. Choose **Add source**, a connector and a short display name without customer data. Pick a starting UTC date or the first available file number. Choose 15 minutes, one hour, six hours or a day. Check the scope and the HTTPS host, authorize recurring imports and confirm with a password and any enrolled second factor.
4. Check the first run in **Sync history**. Creating a source schedules a read. A saved configuration alone does not prove that the provider accepted the credential. The **Bank payouts** screen shows the resulting credits, fees, unmatched lines and discrepancies by month and currency. Add the applicable merchant fee schedule before interpreting differences.
5. Use **Sync now** to request a read from the saved position. Pause before maintenance. **Manage source** changes frequency, replaces a credential or disconnects. Paused sources remain paused when their key changes. Disconnect removes the encrypted material and cancels outstanding work. Also revoke the upstream credential. Retained evidence, history and existing backups follow your data retention policy.

## Connector coverage

| Connector | Required data | What advances the position |
| --- | --- | --- |
| [Qonto](https://docs.qonto.com/api-reference/business-api/transactions-statements/transactions/list-transactions) | [API login and secret](https://docs.qonto.com/guides/authentication/api-key), bank account UUID and UTC start date | A complete set of pages by last update. Only completed credits in EUR or USD are imported. Reversed credits flag earlier evidence. |
| [Stripe](https://docs.stripe.com/api/payouts/list) | Matching live account, restricted `rk_live_` key with read access to the account, payouts, [balance transactions](https://docs.stripe.com/api/balance_transactions/list) and charges | Paid automatic payouts with completed itemization. Pending reconciliation holds the position. Manual payouts are skipped. Failed or cancelled automatic payouts flag previous evidence. |
| [Adyen](https://docs.adyen.com/reporting/automatically-get-reports) | A Report user API key and a scheduled [Settlement details CSV](https://docs.adyen.com/reporting/settlement-reconciliation/transaction-level/settlement-details-report/) per closing batch for one MerchantAccount | The expected account and batch number in the report. A 404 leaves the next number unchanged. |
| Bank gateway | HTTPS endpoint, dedicated bearer token, first sequence | One complete numbered [bank CSV](BANK-SETTLEMENTS.md#bank-credits) at a time. |
| Processor gateway | Same settings and a connected PSP account | One complete [Payrako payout CSV](BANK-SETTLEMENTS.md#payrako-format-for-jèko-and-other-accounts) at a time. Use this for Jèko. |

The first bank integration is intended for the merchant's own Qonto account. A bank key may confer wider rights outside Payrako. The adapter makes GET requests to `thirdparty.qonto.com/v2/transactions` only. It uses `qt:<transaction UUID>` as the credit identity. A usable reference is kept only when it satisfies the settlement identifier format. Long free-text narratives are discarded. An absent reference needs explicit review.

The Stripe connector checks `/v1/account` against the merchant's vault binding before reading payouts. It uses the SDK's pinned API version. It accepts charge, refund, dispute, fee and adjustment categories in EUR, USD and XOF. It checks metadata when available and looks up the original charge when necessary. An absent Payrako reference remains unresolved. The bank reference is the trace ID if supplied, otherwise the payout ID. A missing or delayed trace may require review.

The Adyen reader supports the fixed path `https://ca-live.adyen.com/reports/download/MerchantAccount/<account>/settlement_detail_report_batch_<number>.csv`. Confirm that the actual report URL matches this pattern before relying on it. Adyen supplies the exact URL in `REPORT_AVAILABLE`. Custom names, company-wide exports, other hosts and webhook-driven downloads require the gateway or manual import. A repeated 404 also warrants checking the path, report schedule and first number. The [Jèko transfer API](https://developer.jeko.africa/docs/transfers/integration) is not used to infer the composition of a merchant settlement. A native Jèko payout breakdown has not been verified.

## Gateway protocol

Run a separate authenticated stream per merchant and reporting account. The [reference gateway](https://github.com/payrako/self-hosted/blob/main/statement-gateway.mjs) serves numbered files from a dedicated read-only directory behind an HTTPS reverse proxy. Provide the public HTTPS URL without query, fragment, embedded credentials or a redirect. The live process sends a dedicated bearer credential only to the configured origin.

```http
GET /statements?sequence=1 HTTP/1.1
Host: reports.example.org
Authorization: Bearer <gateway-token>
Accept: application/json
```

For a ready file return HTTP 200, a matching integer sequence and the complete UTF-8 CSV in a JSON string. No other fields are accepted.

```json
{"sequence":1,"csv":"entry_id,booked_on,currency,amount,reference\nBANK-29,2026-12-29,XOF,98,TR-12"}
```

Return 204 when the next file is absent. Missing numbers hold the stream. Publish files atomically, without holes. Never mutate or reuse a published sequence. The reader requests the next number after a successful commit. Split files between complete payouts, with at most 256 KiB, 1,500 rows and 100 payouts per file. Credit identifiers must be unique within the merchant, including across bank accounts. Normalize local IDs with an opaque account prefix. The gateway trusts the upstream producer for the account identity and completeness of its file. Use a distinct directory, token and origin path per stream.

## Scheduling and recovery

* The private live process polls for work every five seconds and claims at most two due sources per tick. PostgreSQL records a 90-second lease. A crash permits another reader to reclaim an expired run. The stale response cannot commit. External requests run outside the database transaction. Pausing cannot recall a request already sent.
* Each authenticated source is bound to its merchant and last authorizing manager. The process rechecks membership, suspension, version, lease and any PSP binding before disclosing the key to its adapter and again before persistence. A suspended merchant cannot start a new read. Another manager can take responsibility through an authorized change. Up to 20 connected sources per merchant are allowed.
* Qonto and Stripe advance by at most seven days per read with a two-minute delay at the upper edge. Qonto rechecks five minutes of updates. Stripe rechecks seven days of arrivals. Historical catch-up runs again after five seconds. Changes outside a reread window or in files already consumed require reconciliation against an independent statement.
* Each window is limited to 80 requests, 12 seconds per request, 40 seconds overall, 4 MiB per response and 16 MiB cumulatively. The same count limits apply to direct reads. Public HTTPS, DNS address validation, a pinned address per connection, certificate verification and no redirects are enforced. Keep infrastructure egress controls in place.
* Network failures, throttling, HTTP 408 and server errors retry after 1, 2, 4, 8 and 16 minutes. A longer Retry-After can extend the delay up to one day. The sixth failure or a permanent error requires operator attention. No response body, password or token belongs in logs or history.
* **Waiting** means the report or itemization has not arrived. **Needs review** preserves the last position. Inspect the reason, fix credentials or the source, then request another sync. Check the journal for stalled sources and distinguish an empty feed from a failing connection. The API returns the latest twenty runs per page. Keep a retention plan for the database and audit history.
* Identical facts are skipped independently of how files were grouped. An amendment or reversal flags the original entry and keeps the whole window uncommitted. Flagged credits stop contributing to received totals. The original evidence and any manual association remain available for investigation. Check the bank and PSP, undo any explicit link, withdraw the affected import and manually import the complete corrected replacement if required. Previously withdrawn IDs are skipped by automatic reads. Review the corrected entries before resuming.
* For rollback, pause all sources, stop the new live worker and preserve tables and keyrings. Older binaries cannot see these warnings or rewrap source credentials. Do not operate settlement review or retire a wrapping key on an old release while unresolved evidence remains.

## Interfaces and verification

The generated [live contract](../contracts/0.1.0/live.json) specifies `POST /v1/live/settlements/sources`. The existing personal session, identity and merchant headers apply. `history` accepts a zero-based page. `create` requires explicit consent. Other commands include the current ID and version. All writes require fresh authentication. Source responses omit keys, login, bank UUID and gateway path. Run totals count bank credits or payouts, not individual payment lines.

The test suite injects controlled HTTPS responses and exercises real PostgreSQL transactions. The deploy suite checks the operator flow in Chromium with blocked provider egress. Validate provider permissions, report availability, pagination and reconciliation against a known merchant sample before any production use. No live account is required for the test suite.

[Cases and alerts](DISCREPANCIES.md) tracks terminal source errors until successful recovery or removal. Credential replacement and immediate retry alone do not clear an alert.

## Refund reconciliation

Stripe synchronization preserves the refund source and charge. Adyen uses Modification Reference and Psp Reference. The Payrako payout feed accepts refund_reference and original_reference. Amendments invalidate prior matches. See the [reconciliation guide](RETURN-RECONCILIATION.md).
