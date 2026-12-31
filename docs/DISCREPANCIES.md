# Live reconciliation cases and alerts

Apply [migration 013](../migrations/013.sql), [014](../migrations/014.sql) and [015](../migrations/015.sql), then start the private live process before updating the console. This process monitors existing and new merchant activity, including historical evidence. The sandbox and merchant API keys have no access. The case worker only reads financial evidence. It never collects, refunds, adjusts fees, replays payment commands or pairs a credit.

## Operator workflow

1. Sign in as the merchant's owner or administrator. Choose **Reconciliation → Live reconciliation → Cases and alerts**. The bell links to unread open cases and failed case notifications. The active merchant and last successful batch are shown above the list.
2. Filter by status, responsibility or evidence type. Search for an exact reference, subject UUID or case UUID. Open a case to compare the evidence, owner, deadline, journal and delivery attempts. Amounts are integers in the currency's minor units on the wire.
3. Mark an alert read for yourself. Claim the case, add an investigation note, release it for reassignment or defer it for 1–168 hours. A manager can release a departed colleague's case. Notes require 5–280 characters. Keep secrets and personal data out of notes. These are durable records visible to other managers.
4. Follow the evidence link. Correct the underlying import, verify the payment, review the receipt, reconnect the source or retry the original payment notification as appropriate. **Check now** processes one batch. Scheduled checks continue when the browser is closed.
5. Accept a justified exception only for the evidence you reviewed. This stops reminders for that observation. Acceptance leaves the discrepancy visible in the original reports. Reopen it manually if needed. The worker reopens it if material evidence changes, and resolves it automatically when the finding no longer applies. A resolved case retains the last observation. Resolution can also reflect withdrawal of an import, disconnection of a source or a rule change. It does not establish settlement.

## Rules

Each merchant has its own versioned settings. The grace period defaults to 72 hours and accepts 0–720 hours. Escalation defaults to 24 hours after detection and accepts 1–720 hours. Date-only evidence starts at midnight UTC. Changes take effect at the next assessment and reset the scan cursors.

| Evidence | Condition |
|---|---|
| Payout | [Settlement checks](BANK-SETTLEMENTS.md) including fee, total, bank, pairing and payment issues. Only missing credit waits for grace. |
| Credit | A source amendment is immediate. Unpaired credits require the optional unmatched-items rule and expiry of grace. |
| Payment | Pending or uncertain past grace. Confirmed collections without an active payment line require the optional rule and expiry of grace. |
| PSP receipt | Unreviewed conflict, unmatched notification or missing reference. Reviewing the receipt leaves the payment unchanged. |
| Statement source | A terminal read error persists through pause or manual restart until successful read or removal. |
| Payment webhook | Exhausted non-test delivery. Requeueing does not clear the case. This type never triggers another outgoing webhook. |

Amount, currency, net, contractual fee, changed source evidence, conflicting receipts, failed sources and exhausted deliveries have immediate critical priority. Other issues begin at warning level. An unresolved deadline triggers one escalation, including a reminder for already critical cases. Deferral is capped at that deadline. Material changes end deferral. The same unchanged observation generates no new event until a timer expires.

## Private API

Use `POST /v1/live/settlements/cases` with the [live contract](../contracts/0.1.0/live.json) and a personal manager session scoped to the merchant. The dashboard proxy uses `live-cases`. The operator and tenant come from the authenticated request. Suspended merchants have read-only access.

| Actions | Inputs and effects |
|---|---|
| `summary`, `history`, `detail` | Counts and policy, filtered list or one case and its journal. Pages are zero-based with 20 entries. |
| `seen`, `scan` | Case ID and current version for an individual read marker, or a single immediate check. These actions are rate-limited. |
| `claim`, `release`, `note`, `defer`, `accept`, `reopen` | Case ID, current case version, explanatory note and fresh authentication. Deferral also takes integer `hours`. |
| `configure` | Current policy version, grace and escalation hours, orphan switch, alert mode, destination version and fresh authentication. |
| `retry` | Failed **event** ID, its current `replays` value as `version` and fresh authentication. The event ID and body stay stable. |

Fresh authentication requires the password and the configured second factor when applicable. On `stale_version` reload the evidence and journal before deciding again. A competing decision, source correction or destination rotation can invalidate an open dialog.

## Email and SMS

Open **Email and SMS** to enroll a recipient. [Notification channels](NOTIFICATIONS.md) have independent consent, priority, event selection and usage caps. Turning off signed case alerts leaves verified email and SMS channels active. Pause each channel to stop these messages too.

## Signed alerts

The console is always available to authorized users of the private live service. Signed webhook delivery starts disabled. Before opting in, upgrade your receiver to [verifyMerchantEvent](https://github.com/payrako/self-hosted-sdk-js#reconciliation-alerts) and complete the [signed test](LIVE-WEBHOOKS.md). In **Rules and alerts**, check the destination host and choose critical only or all priorities. Only subsequent eligible transitions are queued. Existing payment notifications continue unchanged.

The signed envelope contains `id`, `tenant`, `environment`, `timestamp`, `type` and `data`. The `reconciliation.` suffixes are `opened`, `changed`, `reminder`, `escalated`, `accept`, `reopen`, `reopened` and `resolved`. Manual reopening emits `reopen`. Recurrence detected by the worker emits `reopened`. Data is restricted to case ID, kind, version, state, severity and issue codes. Notes, people, amounts, evidence references, credentials and URLs stay out of these alerts. Verify tenant and signature before durably accepting each event. Deduplicate on tenant and event ID. Apply only increasing case versions per tenant and case ID. Gaps and out-of-order delivery are expected.

Delivery follows the same signed transport and backoff as payment notifications, up to six attempts with a 30-second lease. Blocked destinations and unavailable keys require intervention. Open **Failed alerts** to inspect the journal and retry an exhausted attempt after correcting the receiver. Disabling external alerts, reducing their scope, replacing or disconnecting a destination cancels ineligible pending and failed alerts. In-flight requests can still arrive. A replacement requires a fresh test and explicit opt-in.

## Operations

The live scheduler looks for eligible merchants every five seconds and claims up to two at a time. A batch assesses up to 20 payouts and 50 subjects per other evidence type. It saves independent keyset positions, schedules further batches after two seconds and starts another pass after 30 seconds when caught up. Actual latency depends on worker load. A failed batch rolls back, shows a warning and retries after a minute. Delivery polls every three seconds. Monitor `case_scan_unavailable`, `case_alert_unavailable`, overdue watch rows and dead deliveries. The [architecture decision](adr/0015-discrepancies.md) explains serialization and recovery.

Back up the database and independent keyrings before upgrade. For rollback disable case delivery, allow for outstanding sends, stop the live process and use the previous dashboard and service together. Preserve case tables, audit records and key material. An older worker cannot advance the case journal. Include case data in retention and access reviews.

## Refund reconciliation

Optional `watchRefunds` starts off. Enable it after updating signed webhook consumers for `kind=refund`. Unidentified or contradictory statement lines can raise payout discrepancies independently. See the [reconciliation guide](RETURN-RECONCILIATION.md).
