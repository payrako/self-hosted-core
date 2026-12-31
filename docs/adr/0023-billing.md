# One schedule and a separate billing record

## Decision

Billing owns prices, offers, invoice issuance, documents and payment reminders. Subscriptions owns consent, scheduling and payer access. Both participate in the per-merchant transaction when reserving a charge. Live Collections remains responsible for provider evidence. No independent timer in Billing may initiate collection.

A cardless trial starts on explicit consent. Its end creates a payable invoice and requires the payer to return. Price changes require an explicit second decision. A time-limited quote can include a signed adjustment for the remaining fraction of the current period, or defer the change to renewal with no adjustment. Reserve the exact displayed total for the next cycle. A credit larger than the future charge must be handled separately or deferred. Never discard it by clamping the total.

## Consequences

The same calendar covers a single invoice, an installment plan and an indefinite service. An archived price remains valid for prior purchases. Finalized invoice facts and encrypted customer details survive changes to the catalog or legal profile. Late evidence can update payment state without reissuing the document. Notifications run from a durable queue with per-channel limits and cannot retry payment. A notification with uncertain acceptance requires review.

Using a separate billing scheduler or mirroring provider-native schedules would create two owners of a debit, especially during cancellation, recovery and plan changes.
