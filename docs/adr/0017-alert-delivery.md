# 0017 · Separate delivery evidence from submission

Accepted.

The Notifications context owns the delivery history for its own channel subscriptions. Provider adapters authenticate and normalize external facts. The domain derives a delivery result from the set of observed states. A new status on an already accepted message must never enter the sending retry path.

## Consequences

The job retains its original submission outcome. An independent tracking period changes on disable and re-enable. Rotating only the signing secret retains the period and outstanding correlations. The channel envelope protects both kinds of credential. Sending strips the verification secret before invoking an adapter.

An out-of-order or repeated webhook cannot undo a delivery. Contradictory final evidence is reviewable. The channel lock serializes linking both during HTTP completion and webhook receipt. A short bounded buffer covers receipts arriving before the HTTP response. The transport runs outside that transaction. A retained fingerprint of the provider ID supports exact matching without copying webhook payloads into the database.

Polling would require extra read credentials, provider round trips and scheduled work. Callbacks need a reachable HTTPS endpoint. Their absence stays visible as an unconfirmed outcome. [Operations](../ALERT-DELIVERY.md) describes this trade-off and the rollback sequence.
