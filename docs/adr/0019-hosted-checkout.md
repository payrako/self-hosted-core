# 0019 · Hosted checkout and merchant orders

**Accepted**

The merchant determines the price, the payer consents and the provider reports the outcome. Embedding a merchant key in the payer client would combine these authorities. A second payment engine would split idempotency, budgets and reconciliation.

Checkout owns immutable branding revisions and expiring sessions. A random session identifier and a keyed signature form a bearer capability. The server can recover a valid link for an authorized replay without storing the link. Rotation invalidates all signatures made with the previous key. A private bridge accepts only view and confirm. Presentation excludes the merchant key, merchant identifier, phone history and provider secrets.

Live Collections owns purchase eligibility, reference exclusion, reservation, routing and status. Under the same merchant transaction, a confirmation claims a namespaced idempotency key, attaches the payment and reserves the collection. Cancellation competes under the same lock. External dispatch runs after commit. A repeated confirmation can recover the same state without redispatch. A pending or uncertain outcome is reconciled through the existing provider.

The session lifetime limits payer access. A submitted payment outlives that access. Operators must apply the additive schema before rolling out writers, maintain a dedicated origin and monitor outstanding orders during rollback. See [the runbook](../CHECKOUT.md).
