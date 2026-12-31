# 0020 · Referenced refunds on the original account

**Accepted**

A collection can have several partial refunds. A processor can acknowledge receipt before it accepts a return and can report a failure after acceptance. Changing the collection to a single refunded status loses the available amount and makes retries hard to distinguish from new requests.

The Refunds module owns live return intents, reservations, revisions, admission and the balance projection. It reads confirmed collections, settlement evidence and a scoped credential binding. Connectors own optional processor capabilities and translate external evidence. Credentials authenticates scoped grants. Webhooks delivers committed revisions. These roles share one PostgreSQL unit of work for local changes.

Read the original processor before reservation where needed. Recheck the account version, authority, eligibility, settings and balance under the merchant lock. Enforce unique request keys and return references and one unresolved request per payment. Commit the reservation and a revision before using the refund UUID as processor idempotency key. Release all locks for network calls. Persist the result as a worker, then recheck read authority. No routing or fallback is valid for an existing charge.

This favors preventing a second debit over unattended recovery in a crash window. Reconciliation reads and authenticated receipts can resolve a request. A crash before dispatch may require operator investigation. Unsupported providers remain disabled. The separate sandbox allocation policy and prior collection status model are unchanged. See the [operating guide](../REFUNDS.md).
