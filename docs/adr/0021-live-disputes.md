# 0021 · Preserve provider evidence separately from dispute decisions

Accepted

## Context

A signed webhook can arrive late or twice. A PSP can debit a merchant after a provisional credit. A connection can fail after a legally consequential response. Refunds already reserve the same payment.

## Decision

Extend the Disputes bounded context with a live application service and a PostgreSQL adapter. Connectors own scheme-specific facts, required evidence and submission semantics. A signed inbound receipt and deduplicated work item commit together. Workers claim a bounded batch and perform external reads outside database transactions. A new receipt invalidates an older claim. Stripe uses an authenticated snapshot linked through Checkout. Adyen folds the set of signed facts, irrespective of arrival order.

Separate the case outcome, reported funds and response delivery. Check authorization, binding, requirements and revision again before reserving a single attempt. Commit the reservation and its revision before the irreversible call. A unique merchant idempotency key and per-revision constraint prevent duplicates. Finalize in a separate transaction. Newer provider facts take precedence over a late synchronous result. Each transition writes a minimal snapshot, audit event and eligible signed delivery atomically. Refund admission reads the dispute hold through the same merchant transaction boundary.

## Consequences

There is no automatic replay of ambiguous writes. An operator may have to investigate at the PSP after a crash. Evidence bytes and statements stay out of the database and outbox. Merchants retain their own copies. An Adyen reversal alone cannot release a refund. A verified win only releases the dispute-specific guard. New PSP adapters implement an optional capability without changing the sandbox or the routing engine.

See [operating instructions](../DISPUTES.md).
