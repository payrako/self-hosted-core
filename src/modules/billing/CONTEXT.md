# Billing

Defines what a merchant charges for a service and what a customer owes for each period.

## Language

**Product**

A service or item offered by the merchant. Archiving it stops new sales and preserves existing agreements.

**Plan**

An immutable price, currency, included tax rate and frequency for a product. A one-time plan has a single invoice.

**Trial**

An agreed free period with no collection. A first payment after the trial requires fresh payer approval.

**Price change**

An offer that expires unless the payer accepts the new price, effective date and next invoice total.

**Proration**

A signed adjustment for the unused portion of an already paid service period. It is charged or credited once on the next invoice.

**Invoice**

A numbered record of the supplier, customer, period and amount due. Multiple attempts to pay one invoice never create multiple invoices.

**Reminder**

A communication about an unpaid invoice to a customer who opted in. A reminder does not authorize another debit.

**Tax rule**

The merchant's rate and treatment for one category in a declared country of taxation. A revision supersedes the previous rule for new sales.

**Invoice line**

A price, quantity and applicable tax for one service. All lines in the agreement share one currency, calendar and trial. An inclusive price already contains tax. An exclusive price is the taxable base.

**Credit note**

A separate, numbered reduction of one or more original invoice lines. A pre-payment credit reduces the balance to collect. A post-payment credit documents an amount to settle with the customer. A refund moves funds separately.

**Creditable amount**

The original gross amount of a line less all prior credits on that line. The last credit consumes the remaining tax including rounding differences.

**Credit note settlement**

An explicit instruction to return a paid note's full gross to the payer. Billing chooses the original invoice payment and controls issuance and retries. [Refunds](../refunds/CONTEXT.md) reserves and settles the amount. A refusal leaves the document intact. See [ADR 0025](../../../docs/adr/0025-credit-refunds.md).
