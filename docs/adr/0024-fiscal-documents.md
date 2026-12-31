# Preserve the tax basis of an agreement and its corrections

## Decision

Billing resolves the merchant's declared country and category at enrollment. Each line names a published rule revision and a pricing basis. Snapshot the priced lines for the whole agreement. The accepted gross amount remains authoritative across renewals. A changed rule requires a new agreement for that price. Existing single-price agreements retain the plan's included tax and proration.

Use separate append-only numbered credit notes linked to invoice lines. Allocate tax cumulatively against the original rounded line tax. The scheduled debit reads the outstanding balance under the same merchant lock. Reducing an unpaid amount invalidates stale checkout decisions. Closing the last unpaid balance requires explicit agreement closure. A post-payment note does not initiate a refund.

## Consequences

Recomputing from the current catalog would rewrite historical tax and could change an authorized payment. Locking terms avoids this but requires the merchant to review continuing sales when local rules change. Out-of-band refunds and credit notes require reconciliation. Pricing, issuing and crediting never contact an external tax service.
