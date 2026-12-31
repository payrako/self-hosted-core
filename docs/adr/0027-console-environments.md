# 27. Separate console selection from merchant execution

Accepted. See the [personal access protocol](../ACCESS.md#merchant-environments) and [live collections](0010-live-collections.md).

## Context

Operators need one merchant-wide view across console pages. A global server flag could redirect another operator’s work or a running subscription. A browser-only preference cannot invalidate an old form when another tab switches away and back.

## Decision

Merchants owns an environment and monotonic revision per personal session and merchant. PostgreSQL stores changed choices in `console_environments`. A fresh session starts in Sandbox. The API projects the effective choice into the authenticated workspace, using current membership and the installation policy. Production requires an owner or administrator and explicit installation support. A missing grant yields a Sandbox view. The switch never grants credentials, enables checkout, changes a processor account or sends a payment.

The application checks the caller and session, holds membership and session locks, then takes a transaction lock on the session and merchant pair, including the first write. A stale revision fails even after a round trip. Repeating the current selection at the current revision leaves it unchanged. The change and the organization history entry commit together. Session deletion removes its choices.

The personal merchant request carries that binding. Each runtime checks its own environment and the current choice. Command admission rechecks the binding under the same lock. A previously admitted operation can finish in its original environment. Pending jobs, payment links, webhook evidence, refunds, subscriptions and SDK requests retain their original grants and destinations. No cross-environment fallback is allowed.

Reporting reads `live_collections` in the private runtime only. It groups the last 90 UTC calendar days by creation day, currency and processor. Gross volume sums confirmed amounts in integer minor units before fees and refunds. The success rate divides confirmed by confirmed plus rejected and declined collections. Pending and unknown counts remain visible separately. Identity, team and merchant profile settings remain shared.

## Rollout and rollback

Back up the database, drain the affected writers, apply migration 025 and release the console, API and live service together. Configure the same `PAYRAKO_CONSOLE_PRODUCTION` policy on both processes. Missing or empty disables console access, `managed` preserves manager access for the optional live installation and a comma-separated merchant list narrows it. Keep the live service private. Independent merchant API and operation allowlists continue to apply.

To close console access, set the policy to the empty string on both processes and recreate them. Review active machine integrations separately. For a binary rollback, restore the matching prior set together and keep the additive table. A rollback to pre-selector binaries restores the earlier access model. Keep the live service offline if the new access restrictions must remain in force. Existing audit history stays intact.
