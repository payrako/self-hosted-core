# Subscriptions

Defines repeat instructions and their due dates.

## Language

**Mandate**

The reference authorizing recurring debits.

_Avoid_ Schedule

**Occurrence**

One due instant on a schedule, identified independently of how often it is checked.

_Avoid_ Attempt

**Subscription**

An agreement for a fixed amount and currency at a regular interval, with an optional limit on successful payments. Its first payment requires the payer's explicit approval.

**Enrollment**

The payer's agreement to the terms and first payment. Automatic renewal also requires the original provider to confirm a reusable payment method.

**Renewal**

A subsequent occurrence. A merchant-initiated renewal uses the original mandate. A payer-initiated renewal requires a fresh approval for that occurrence.

**Suspension**

A temporary stop to future occurrences. Resuming skips missed dates without collecting arrears.

**Cancellation**

An irreversible stop to future payments. A payment already submitted or reserved remains subject to its own outcome.
