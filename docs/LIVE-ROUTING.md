# Live routing and failover

Use a private operator console with the optional live process. Apply migrations through [016](../migrations/016.sql). Existing merchants start with no published policy. Manual collections and sandbox routing stay independent.

## Configure a merchant

1. Select the merchant in a personal owner or administrator session. [Connect Stripe and Adyen](HOSTED-COLLECTIONS.md) with this merchant's live keys. Each initial lookup contacts the provider.
2. Open Routing → Live routing or Developers → PSP vault → Live routing. Select the accounts and order. Choose a strategy, an optional EUR or USD first choice and automatic failover. With one account, no backup is available.
3. Simulate using a non-personal reference, amount and currency. This uses the draft and stored measurements without any provider request, credential decryption or financial write. A later review uses the latest published policy and health.
4. Enable routing, publish and reauthenticate with password and second factor when required. Concurrent edits return `stale_version`. To roll back, restore a revision as a draft, review and publish it as a new version. Disabling routing prevents future routed links and invalidates outstanding reviews.
5. Create a link. Check the merchant, total, reference, processor order and receiving accounts. A review lasts five minutes in one session. Consent and fresh authentication authorize at most one creation request. Share the link from that provider's receipt only with the intended payer.

Amounts use integer cents, from 50 to `PAYRAKO_HOSTED_LIMIT` (1000 by default). Jèko uses its own [direct XOF workflow](LIVE-COLLECTIONS.md). Application keys, the sandbox checkout and refunds cannot use the live routing endpoint.

## How a decision is made

Merchant bindings, compatible currencies, amount limits and temporary pauses determine availability. A currency preference takes precedence over the strategy. With failover off, the first choice is binding. If an account cannot accept the order, review the result before making any changes.

| Strategy | Selection |
| --- | --- |
| Fixed priority | Use the configured order. |
| Weighted split | Assign a stable bucket from 0 to 99 to each merchant and reference. Positive integer shares must total 100. With failover enabled, eligible shares are normalized. This is a distribution over references, without a fixed per-batch quota. |
| Adaptive | Prefer the least sampled eligible account until each has three checks. Then prefer the highest technical success ratio followed by the shortest average successful check. Ties preserve priority. |

The latest 20 probes within 24 hours belong to one merchant, provider and credential version. A failed probe or rejected or unresolved creation reduces technical availability. A payer decline does not. Two consecutive failures within a minute temporarily exclude an account for 60 seconds after the last check. It becomes eligible again on demand. Credential rotation starts a new window. The preview and review expose the decision and the observations used. Use these measurements to assess technical availability. Card approval rates require separate evidence.

## Handling failure

| Observation | Operator action |
| --- | --- |
| Checking | Wait for the read-only account check. A timeout, provider outage, rate limit or disabled capability can advance to a reviewed backup before link creation. |
| No submission or stopped | No financial request was committed for this run. Verify the bindings and history first. A new review can use the same order when no other claim or collection owns it. A denied credential or mismatched account stops the run. |
| Submitted | Inspect the chosen provider's collection. Pending and declined orders stay there. No automatic financial retry is made. |
| Needs review | Use [reconciliation](HOSTED-COLLECTIONS.md#confirm-and-recover) with the original provider. A network error after dispatch, a 5xx or missing response may still have produced a payable link. Never create a replacement to work around an uncertain result. |

The original provider's signed notification and authenticated lookup update the same receipt. A confirmed outcome refers to processor evidence. Check capture and settlement separately. The operator log lists the latest 25 runs with policy version, decisions, checks and current receipt state. Provider credentials, responses, hosted URLs and payer details stay out of the log. Treat account identifiers and order references as private operational metadata.

## Private API and maintenance

[OpenAPI](../contracts/0.1.0/live.json) defines GET and POST on `/v1/live/routing`. The same-origin dashboard proxy accepts the explicit `live-routing` intent. Require a personal session and the selected merchant. Read the snapshot with GET. POST accepts `preview`, `publish`, `prepare` and `confirm`. A confirmation acknowledgement means the command has been handled. Read the journal by ticket to determine whether anything was sent. A repeated confirmation cannot send twice.

Stop intake before upgrading and preserve PostgreSQL and all keyring generations in protected backups. Migration 009 adds three tables and indexes without modifying prior collections. Run the migration before starting any new live service. Keep one live replica. To revert, stop admissions, wait for preflights to end and reconcile outstanding attempts. Keep the upgraded schema and all order history intact. The previous application can continue manual collections after this check. See [the decision record](adr/0011-live-routing.md).

Use `pnpm test` with the disposable PostgreSQL test environment. The [domain](../test/live-routing.mjs) and [integration](../test/live.mjs) suites exercise the real connector implementations with synthetic transport. Acceptance against a merchant account requires separate authorization.

The [merchant API](MERCHANT-API.md) can use the published policy for hosted payments under a separate machine grant. The personal routing endpoint stays private. Routing preflights recheck grant validity and merchant limits before reservation.
