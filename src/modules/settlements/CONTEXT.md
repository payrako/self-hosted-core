# Settlement reconciliation

A **payout** is one processor's transfer to a merchant bank account, with its own payout reference, settlement date and currency. The processor statement allocates signed items to it. This context never moves funds.

A **credit** is an independent bank entry. Its immutable entry ID identifies the evidence. Its transfer reference is only a matching key. A **pair** uses one payout and one credit, either uniquely identified by that key or associated explicitly by a manager.

A **commission schedule** is a merchant contract in effect on the payout date for one processor account and currency. Every payment is checked individually. A **difference** is a monetary or evidence mismatch and remains visible until the evidence or contract is corrected.

An **import** is a complete normalized statement. Retiring it withdraws its evidence and preserves the audit record. It cannot change the status of a collection.

A **refund reconciliation** is a read-only explanation of one refund attempt, or a credit note without an attempt. An exact processor debit joins its original payment and document to one complete payout. Only the net payout is compared with the bank credit. [ADR 0026](../../../docs/adr/0026-refund-reconciliation.md) defines ownership, state changes and rollback.
