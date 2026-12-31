# Payrako context map

Payrako orchestrates a merchant's own processors. The sandbox records simulated effects. A confirmation never represents a balance held by Payrako.

## Boundaries and ownership

| Context | Owns | Collaborations |
|---|---|---|
| [Payments](src/modules/payments/CONTEXT.md) | Operation, authorization, capture and available amount. [Refunds](src/modules/refunds/CONTEXT.md) owns referenced return intents and balances. [Transfers](src/modules/transfers/CONTEXT.md) supplies allocation policy. | Checks merchant admission, pins routing, reserves against a locked parent and emits a revision. |
| [Merchants](src/modules/merchants/CONTEXT.md) | Merchant settings, connected accounts and daily consumption | Supplies eligibility at admission and again before dispatch. |
| [Routing](src/modules/routing/CONTEXT.md) | Published policy, version, ranked decision | Reads eligible accounts and a processor snapshot. Preview and creation use one decision function per environment. [Live routing](docs/LIVE-ROUTING.md) ranks compatible accounts using merchant-specific observations. |
| [Connectors](src/modules/connectors/CONTEXT.md) | Processor capabilities, translation and outside evidence | Supplies routing facts and handles one named attempt. [Adapters](docs/CONNECTORS.md) translate transport responses, evidence and signed callbacks. |
| [Execution](src/modules/execution/CONTEXT.md) | Attempt, dispatch and outcome | Claims queued operations and asks Payments to settle. Only a proven non-send permits fallback. |
| [Discrepancies](src/modules/discrepancies/CONTEXT.md) | Cases, individual alerts, decisions, escalation and delivery consent | Reads settlement, collection and sync evidence. Uses the Webhooks transport. See [ADR 0015](docs/adr/0015-discrepancies.md). |
| [Notifications](src/modules/notifications/CONTEXT.md) | Verification, recipient consent, rules, submission budgets and delivery status | Consumes case revisions in the same commit. Uses Credentials for envelope encryption and independent mail and SMS adapters. Owns [delivery evidence](docs/ALERT-DELIVERY.md). See [ADR 0016](docs/adr/0016-notifications.md) and [ADR 0017](docs/adr/0017-alert-delivery.md). |
| [Statement sync](src/modules/statement-sync/CONTEXT.md) | Source authorization, reporting credential, schedule, position and run history | Uses Credentials for encryption and sends validated bank and PSP evidence to Settlement Reconciliation. See [ADR 0014](docs/adr/0014-statement-sync.md). |
| [Settlement reconciliation](src/modules/settlements/CONTEXT.md) | Processor statements, commission contracts, bank credits and explicit pairings | Compares read-only live collection evidence with independently imported bank and PSP entries. |
| [Reconciliation](src/modules/reconciliation/CONTEXT.md) | Comparison, discrepancy and review | Compares evidence to pending attempts and settled operations. Can request confirmation, never dispatch. |
| [Billing](src/modules/billing/CONTEXT.md) | Catalog, price offers, invoice snapshots and reminder queue | [Billing](docs/BILLING.md) joins the subscription transaction at authorization and renewal. Collections supplies payment evidence. Notifications supplies verified senders. |
| [Subscriptions](src/modules/subscriptions/CONTEXT.md) | Mandate schedule, next occurrence and revocation | Submits sandbox debits through Payments. [Live agreements](docs/SUBSCRIPTIONS.md) reserve each attempt with Live Collections and use the original PSP account through Connectors. |
| [Disputes](src/modules/disputes/CONTEXT.md) | Dispute lifecycle and refund blocking | Shares the payment lock with Reservations. A return follows the Transfers policy. |
| [Webhooks](src/modules/webhooks/CONTEXT.md) | Inbound receipt, outgoing notification, delivery and replay | Deduplicates evidence for Execution and delivers committed revisions to the merchant. |
| [Reporting](src/modules/reporting/CONTEXT.md) | Read-only views of volume, activity and history | Reads scoped projections. Available actions remain advisory. |
| [Organizations](src/modules/organizations/CONTEXT.md) | Ownership, membership, invitations and team permissions | Resolves access for a verified person and delegates merchant lifecycle to Merchants. |
| [Checkout](src/modules/checkout/CONTEXT.md) | Payer access, merchant profile revisions and order links | Delegates reservation and all financial outcomes to Live Collections. |
| [Live collections](src/modules/live-collections/CONTEXT.md) | Merchant review, real collection, direct operator action or [hosted link](docs/HOSTED-COLLECTIONS.md) and authoritative receipt | Uses a live provider binding from Credentials, an explicit connector and verified Identity and Organizations grants. Never participates in sandbox routing. |
| [Credentials](src/modules/credentials/CONTEXT.md) | Scoped application grants, provider envelopes and rotation | Requires current membership, delegates step-up to Identity and supplies merchant-specific material only at the adapter boundary. |
| [Identity](src/modules/identity/CONTEXT.md) | Actor, merchant scope and checkout access | Authenticates the caller before executing a command. |
| [Audit](src/modules/audit/CONTEXT.md) | Attributed control actions | Records each change alongside the owning command. |

## Consistency

1. **Acceptance.** The merchant, kind and request key identify one intent. A replay with a different normalized command is a conflict. Acceptance, quota, reservation, pinned version and the first notification commit together.
2. **Reservation.** Captures and cancellation consume authorization. Refunds consume successful collections or captures. [Live refund reservations](docs/REFUNDS.md) have no automatic expiry. Payrako requires evidence before releasing the amount. Each child uses the confirmed provider of its parent. Disputes and reservations serialize on that parent.
3. **Dispatch.** Save the attempt before sending. No database lock spans transport. A lost response or a crash after sending requires evidence from that same attempt. An unresolved discrepancy remains open for review.
4. **Settlement.** A confirmed effect, parent state if applicable, operation revision and outgoing notification are one local change. An incoming receipt participates in this change. Redelivery cannot run the financial command again.
5. **Recurring collection.** Accept the debit and advance the local-calendar due date together. A revoked schedule stays revoked.

A merchant order is reserved across all live connectors before dispatch. The connector decides how to verify a payment. A hosted notification schedules an authenticated lookup. The live ledger owns the transition and the audit record.

See [architecture and recovery](docs/architecture/README.md) and [transaction boundaries](docs/adr/0004-module-boundaries.md).

## Live evidence and delivery

[Live collections](docs/LIVE-WEBHOOKS.md) owns the original provider, attempt, receipt assessment and status transition. Reconciliation classifies open payments and schedules reads. Webhooks delivers committed revisions using a versioned destination encrypted by Credentials. On a status change the ledger and delivery share a transaction. Remote reads and outbound POSTs run after their claim commits. Replaying a delivery has no path to collection dispatch. See [ADR 0012](docs/adr/0012-live-reconciliation.md).

## Merchant API

[Credentials](src/modules/credentials/CONTEXT.md) owns server grants, MFA-gated delegation and merchant limits. [Live Collections](src/modules/live-collections/CONTEXT.md) owns idempotency, machine attribution and the same order reservation used by the dashboard. [ADR 0018](docs/adr/0018-merchant-api.md) records the transaction boundary. The [public contract](contracts/0.1.0/merchant.json) has no authority over vault, identity or rule publication.

## Disputes on live collections

The [live dispute flow](docs/DISPUTES.md) extends the existing [Disputes](src/modules/disputes/CONTEXT.md) context. Connectors verify provider notifications and expose an optional dispute port. Live Collections binds the original merchant, account and collection. Disputes owns observations, projections, decision reservations and history. Credentials authenticates the actor and explicit scope. Webhooks delivers immutable revisions on opt-in. Refunds reads the hold during admission and rechecks before reservation. Settlement reports continue to record actual movements. See [ADR 0021](docs/adr/0021-live-disputes.md).

[Fiscal documents](docs/FISCAL.md) extend Billing. Credentials gates publication and correction. Billing snapshots prices and country rules and numbers each credit note. Subscriptions serializes a balance change and payer approval against the same schedule. Checkout exposes the agreement's documents. Refunds handles independent movements of funds. See [ADR 0024](docs/adr/0024-fiscal-documents.md).

[Credit note settlement](docs/CREDIT-REFUNDS.md) connects Billing to Refunds through a transaction-scoped port. Billing owns the document and authorizes its correction. Refunds owns the monetary hold, original processor, attempts and settlement. Webhooks carries the optional link, while Checkout exposes only the latest status. See [ADR 0025](docs/adr/0025-credit-refunds.md).

[Refund reconciliation](docs/RETURN-RECONCILIATION.md) extends Settlement Reconciliation. Billing and Refunds supply read-only documents and attempts. Statement Sync imports debit identities. Discrepancies observes missing debits and mismatched payouts. Credentials enforces the dedicated server read scope. See [ADR 0026](docs/adr/0026-refund-reconciliation.md).
