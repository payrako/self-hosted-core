# Payments

Tracks a merchant instruction across its lifecycle.

## Language

**Operation**

One merchant instruction in one currency with a durable identity and a sequence of revisions.

_Avoid_ Attempt, event

**Authorization**

A hold on a manual payment from which a capture or a cancellation may be requested.

_Avoid_ Collection

**Reservation**

The amount a child operation consumes from its parent while pending or successful.

_Avoid_ Settlement

**Capture**

A collection against a prior authorization, up to its remaining amount.

_Avoid_ Refund

**Cancellation**

Release of the entire remaining authorization.

_Avoid_ Return

**Split**

A collection allocated across named beneficiaries in integer minor units.

_Avoid_ Payout
