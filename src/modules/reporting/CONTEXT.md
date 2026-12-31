# Reporting

Describes merchant-scoped activity over a defined interval.

## Language

**Collected volume**

Total successful collections and captures in one currency during a UTC interval.

_Avoid_ Balance

The [production overview](../../../docs/adr/0027-console-environments.md) groups confirmed collection amounts by creation day, currency and processor. Repeated webhook receipts cannot add volume to a collection. Settlement reconciliation owns bank deposits and fees.

**Finalized collection**

A successful or failed payment, capture, recurring debit or split.

_Avoid_ Pending operation
