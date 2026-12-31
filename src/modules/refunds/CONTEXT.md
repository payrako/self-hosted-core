# Refunds

Defines how a collected amount may be returned to the payer.

## Language

**Refund**

A child of a successful collection or capture, made through the original processor.

_Avoid_ Cancellation, return

**Remaining share**

A beneficiary's original allocation less all active refund reservations against that allocation.

_Avoid_ Balance

## Live refunds

A **return reference** identifies a merchant's request against one original payment. A **reservation** holds the requested minor units while the result is unknown or pending. An **acceptance** consumes them while allowing a later failure or reversal. A **refund balance** is the original amount less reservations and accepted or successful amounts. A positive amount alone never authorizes a return.

The application uses scoped collection and vault reads, optional refund capabilities and signed evidence. The domain owns amount and transition rules. The separate sandbox share policy remains deterministic. See [ADR 0020](../../../docs/adr/0020-live-refunds.md) and the [runbook](../../../docs/REFUNDS.md).

**Linked attempt**

A referenced refund against a numbered post-payment credit. Billing supplies the original payment, provider, invoice currency, captured amount and approved credit total. Refunds enforces the same evidence, holds, daily budget and reconciliation as independent refunds. See [ADR 0025](../../../docs/adr/0025-credit-refunds.md).
