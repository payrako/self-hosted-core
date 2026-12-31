# Disputes

Tracks challenges to successful collections.

## Language

**Dispute**

A challenge against a successful collection or capture that blocks refunds while open or lost.

_Avoid_ Return

**Won dispute**

A resolved challenge in the merchant's favor that lifts the dispute hold.

_Avoid_ Refund

## Live language

**Inquiry** requests information about a payment. The issuer may later open a formal dispute. Only eligible formal disputes can be accepted.

**Chargeback** describes a provider-reported debit. A provisional **reversal** can be followed by a second chargeback. Movement of funds, issuer outcome and merchant response are independent observations.

**Response** reserves one decision for one reviewed revision. An unconfirmed response blocks further submission. **Defense requirements** come from the original PSP account. Evidence is transient.

Signed receipts, case revisions, grants, the [decision record](../../../docs/adr/0021-live-disputes.md) and [runbook](../../../docs/DISPUTES.md) define the live boundary. No changes to sandbox lifecycle commands are required.
