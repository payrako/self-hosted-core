# ADR 0026 · Derive refund reconciliation from active evidence

Accepted

## Context

Processor acknowledgements, fiscal corrections, payout reports and bank credits have independent timelines. A single credit note can have multiple attempts. One payout can contain multiple returns, fees and unrelated receipts. Matching equal amounts or copying a final status into Billing would assign ambiguous rows and leave stale results after a reversal.

## Decision

Settlement Reconciliation owns this read model. Billing owns numbered credit notes. Refunds owns the original attempt, processor identity and state. Statement Sync and the manual import path normalize the same debit keys. Discrepancies owns incident state, grace periods and escalation. No new writer, credential or dispatch path is needed.

Store the source identifiers on the immutable statement item. Resolve a Payrako UUID or non-UUID provider identifier under the same tenant, processor and store. Require a unique active debit. Check the original collection, optional charge, amount and currency, refund state and linked document. Reuse the existing payout domain calculation and bank pairing. A manual association explicitly accepts the booking date. A credit confirms the complete net batch.

A page is bounded to twenty subjects. Load matches, batches and their lines in sets. Evaluate each distinct payout once per page. Read under the existing tenant transaction or console snapshot. Keep raw bank entry IDs inside the operator boundary. Use the original note as a stable cursor anchor after its first refund. The live read grant is independent of write permissions.

## Consequences

A new observation can invalidate a previous match. A changed source must be resolved explicitly. The initial coverage is positive net payouts and posted credits in a single supported currency. Read cost scales with distinct batches on the page. Avoid materializing another financial ledger until measurements justify the cost of invalidation.

Apply 024 after 023 with a verified backup and writers paused. Restart the matching readers before enabling the new permission or tracking policy. Legacy references remain null. For rollback pause sync and monitoring, revoke dedicated grants and keep the additive schema, evidence and case history. Older readers cannot interpret new scopes, cases or debit identifiers. Keep affected live readers offline until upgraded. See the [runbook](../RETURN-RECONCILIATION.md).
