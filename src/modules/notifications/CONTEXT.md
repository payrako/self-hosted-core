# Merchant notifications

A merchant chooses who receives operational alerts about reconciliation cases and how much traffic each destination should receive.

## Language

**Channel**

A merchant's subscription for one recipient, provider, sender and set of rules. Different people can follow different priorities.

**Verification**

Evidence that a recipient received an enrollment code. Verification authorizes future alerts for this channel. A change of destination, credentials or provider requires new verification.

**Acceptance**

The provider acknowledged submission. Acceptance alone says nothing about receipt in a mailbox or on a phone.

**Uncertain submission**

A send whose outcome could not be established. It requires review whenever another submission could produce a duplicate.

**Limit**

The maximum number of automated case messages submitted on a channel in a rolling 24-hour window. Provider billing can count SMS segments separately.

**Delivery report**

A provider's authenticated observation about one submitted message. A delivered result does not establish that anyone read the message.

**Tracking period**

A channel-specific window for matching provider responses. Disabling tracking ends the period. Rotating the callback secret keeps it open.

**Unconfirmed delivery**

A tracked message that has no final result within 24 hours of acceptance. A late report may resolve this condition.

**Conflicting evidence**

Both a provider delivery and a terminal failure for one message. The operator reviews this without replaying the submission.
