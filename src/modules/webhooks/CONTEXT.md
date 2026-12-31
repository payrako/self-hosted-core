# Webhooks

Separates processor evidence from merchant notifications.

## Language

**Receipt**

The first acceptance of a specific incoming event for a merchant and processor.

_Avoid_ Attempt

**Delivery**

A send of a committed revision to the merchant.

_Avoid_ Payment

**Replay**

Another delivery of the same exhausted notification.

_Avoid_ Re-execution

**Live receipt**

An authenticated notification for one merchant and provider. Further copies of the same evidence count as duplicates. A conflict calls for investigation.

**Merchant destination**

The receiving service selected by a merchant. A verified destination receives signed collection revisions. A notification is bound to the destination version that accepted it.
