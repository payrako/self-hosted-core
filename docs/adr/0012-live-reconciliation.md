# 0012 · Separate authenticated receipts, collection checks and merchant deliveries

A processor may deliver the same event at different times, while a user or worker is already checking a collection. We retain a scoped receipt, serialize application of the evidence and lease each remote read separately. Committing a changed outcome also queues a signed revision for a verified merchant destination, so retries can recover notification delivery without a second payment.

A matching signed Jèko receipt can establish success. Stripe and Adyen notifications schedule authenticated reads, including when an early creation response was lost. The journal excludes raw payloads, credentials, hosted URLs and payer details. Replacing a destination cancels outstanding deliveries for its previous version to prevent historical events from going to a new recipient.
