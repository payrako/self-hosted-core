# 0018 · Merchant-owned server payments

Accepted for the private integration release. [Operator guide](../MERCHANT-API.md).

## Decision

Keep the public sandbox and personal approval flow intact. Expose a dedicated server contract in the private live composition root with explicit merchant admission. A manager delegates read or payment privileges through a scoped grant with MFA, password confirmation, one-time disclosure and an audit trail. The tenant is derived from the digest. Revocation and effective permissions are rechecked under the merchant lock before each guarded step. An immutable payment stores either the person or the application key that reserved it.

Credentials owns grant lifecycle and versioned admission limits. Live Collections owns API request identity and links it to the same collection and routing records consumed by reconciliation, notification and bank matching. A unique merchant/request hash guards each intent. The keyed fingerprint covers a canonical reference, currency, integer amount, method and normalized payer number. PostgreSQL holds neither a raw idempotency key nor a new copy of the phone number.

The claim, UTC budget check and direct reservation or preflight are atomic. An invalid intent rolls back the claim. The router pins the latest published policy and account versions before leaving the transaction. A probe may move to another authorized account before a financial reservation. The existing unique merchant/order constraint arbitrates console and API commands. The outbound call happens once after commit. An uncertain response never releases the order. A stalled preflight may expire before money moves. Claim history is retained for the life of the linked records.

A replay returns current evidence. Storing an HTTP response indefinitely would preserve stale state and sensitive action URLs. Read-only grants can never retrieve the encrypted action. Application keys do not inherit personal sessions, administrative endpoints or the simulator's operation surface. The new response distinguishes Adyen authorization from settlement without changing previous notification types.

## Consequences

The origin and secret provisioning remain operator responsibilities. No live merchant is enabled by migration. The shared development stack is not a public deployment model. Keep the stable intent key during recovery. Before processing real traffic, verify the transport and callback path against approved merchant accounts, enforce production isolation, rehearse restoration and agree on retention with the merchant.
