# 0015 · Durable reconciliation cases and signed alerts

Accepted.

## Decision

Use a separate Discrepancies context for investigation, deadline, acceptance, individual read state and notification consent. Keep Settlement Reconciliation authoritative for monetary comparisons. Read the existing live collections, receipts, deliveries and statement sources as evidence. The composition root supplies settlement readers and destination lifecycle hooks. No case command can change a financial record.

A unique merchant, kind and subject identify a case even after recurrence. A stable evidence fingerprint constrains acceptance. A manager decision checks the current version and re-samples the underlying facts. Every transition appends one version to the journal. Optional delivery attributes on that revision form a transactional outbox. Mutable delivery attempts never change the event body. The Webhooks context owns signing, the transport and retry delays.

## Alternatives and consequences

Computing the list on every dashboard visit loses deadlines when the browser closes and cannot preserve attribution. Synchronous notifications from payment transactions couple checkout to receiver availability. A broker would add a second durable system to operate. A PostgreSQL worker fits today's existing process and supports a restart without losing the journal.

Background batches acquire a merchant watch row with `SKIP LOCKED` and use a repeatable snapshot. Dashboard reads share the report snapshot path, independently of payment dispatch. Mutations serialize with the merchant and watch locks. Keyset cursors bound work per subject class. New rows behind a cursor are visible on the next pass. Timers are best effort. Monitor lag before increasing volume.

Delivery is at least once. Lease recovery and replay preserve identity. Matching the destination version, attempt and replay counter prevents stale completions from replacing newer results. Replacing the destination revokes consent in the same transaction. No payment delivery failure can generate a loop through that failed channel. See [operations and rollback](../DISCREPANCIES.md).
