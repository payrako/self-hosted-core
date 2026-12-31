# Checkout

Checkout owns the merchant's versioned payer profile and the lifecycle of an order link. Its aggregate is a checkout session with a tenant, issuing grant, immutable purchase, pinned profile revision, expiry and optional cancellation or submitted payment. Only an open session can accept consent. Branding changes apply to future sessions. Disabling the profile closes open sessions.

Managers publish or cancel via personal reauthentication. Merchant servers create, read and cancel through scoped grants. Payers hold a limited bearer capability and select a method. The composition root binds Credentials and Live Collections through ports. Reservation and attachment share the merchant transaction, and PSP dispatch follows commit. Checkout has no authority over the financial outcome. See [ADR 0019](../../../docs/adr/0019-hosted-checkout.md).
