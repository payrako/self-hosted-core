# 0016 · Verified merchant notification channels

Accepted.

Discrepancies publishes eligible revisions through a port in the case transaction. Notifications owns subscriptions, recipient verification, limits, provider adapters, the outbox and its review log. Delivery needs neither a new broker nor a running browser. The worker never holds a database transaction over a provider call.

An outbox entry is unique per merchant, channel and case revision. A version fence prevents sending an older queued message to a replacement recipient. Independent consent, encrypted material and pause state per channel let two recipients choose different policies. The trade-off is that an operator must replace a shared key on each affected channel.

Synchronous sending would couple provider availability to a case decision. Reusing the signed webhook queue would mix machine delivery with human consent and could create a notification feedback loop. Treat ambiguous submissions as uncertain unless the provider's idempotency guarantees cover the retry window. See [operations](../NOTIFICATIONS.md).
