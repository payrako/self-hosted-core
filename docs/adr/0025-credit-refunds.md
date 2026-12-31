# ADR 0025 • Settle a credit note through the original payment

Accepted

## Decision

A credit note adjusts gross and tax once. A refund moves money and may later fail or reverse. Keep each lifecycle in its existing context. Billing accepts an explicit instruction with the note or later against an existing note. It derives the payment from the paid invoice and the gross from the original credited lines. Refunds owns eligibility, credentials, capture evidence, reservation, provider interaction and reconciliation for both entry points. Checkout projects only the last visible result. The shared boundary carries payment facts and immutable references, never vault material.

Reserve the amount and persist the document, idempotency result, audit and notification in one merchant transaction. Release the lock during read-only processor verification, then check the decision a second time. After commit dispatch once with the reserved refund ID. Keep the fiscal record intact on refusal. A unique partial index protects one active attempt per merchant and note. Failed or reversed attempts remain in history.

## Alternatives and consequences

Automatically refunding every post-payment document would change historical integrations and could duplicate external settlements. Asynchronously linking a standalone refund by amount would make two identical notes ambiguous. A separate billing gateway would duplicate the payment, dispute and webhook controls. The explicit relationship and shared execution path let merchants opt in per decision.

A database commit cannot include an external PSP. A crash before submission can leave an unknown reservation without a remote movement. Preserve that hold and reconcile rather than sending again. A mixed history of successful standalone and linked refunds is deliberately blocked on one payment. Escalate this case to the merchant. See the [operating procedure](../CREDIT-REFUNDS.md).
