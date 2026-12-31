# Integration credentials

A merchant API key authenticates an application. A personal session authenticates a team member. Only a verified manager can grant machine access. Access never includes team administration, payout approval, connector configuration or vault management. A grant is bound to one merchant and environment for life. Retiring keys can be revoked during the overlap but cannot be edited or rotated again.

An outbound credential belongs to one merchant, provider and environment. Each replacement has a new version and data key. Revocation destroys the online encrypted payload and disables that connector. A tombstone prevents silent fallback to default credentials. Removing ciphertext here does not revoke the credential at the external PSP.

Identity verifies the person, Organizations verifies the membership, Merchants owns connector activation, and Credentials manages grants and secret versions. Trusted connector adapters receive only their own material. The core payment model never sees plaintext credentials.

**Live grants** delegate read access and optionally collection initiation to a single merchant server. A signed-in manager with a second factor accepts the delegation. The operator controls admission. The merchant owns versioned limits within operator ceilings. A pause leaves reads and existing payment evidence available. Keys are distinct from outgoing PSP credentials. See [merchant payments](../../../docs/MERCHANT-API.md).
