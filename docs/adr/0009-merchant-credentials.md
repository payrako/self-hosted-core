# Separate application access from provider authentication

## Decision

A merchant application receives a random scoped bearer key. Identity continues to authenticate people and the historical demo. Organizations controls personal membership. Credentials owns the application grant and outbound provider secret. Merchants owns provider activation. A credential manager must be a current owner or administrator and must reauthenticate before every mutation. API keys cannot administer the console or approve payouts.

The composition root installs a per-request application principal, validates grants before dispatch and again inside the writing transaction. Operations record the key identifier. The original user and static API paths remain valid. A version check on each change and a merchant-scoped transaction lock serialize changes. Payment processors never receive a Payrako bearer token.

The caller needs the API secret only at issuance. Storing a digest is sufficient here. An adapter must use a provider secret at runtime, so it needs reversible storage. A separate data key protects each version, and a dedicated wrapping key protects the data key. Binding the environment, merchant, provider and revision to both envelopes prevents cross-row reuse. These are different trust boundaries and different lifecycles.

## Consequences

Credential operations share a database transaction with audit changes. Disabling a stored credential disconnects the provider. An absent record preserves the historical simulator defaults. A removed record blocks that fallback. An adapter resolves its own material before outbound work and never keeps it in the global registry. A local failure before sending is recorded as `not_sent`. An ambiguous transport failure still requires reconciliation.

The local keyring avoids a cloud dependency and is appropriate only for trusted, private sandbox hosts. An operator controlling both the database and the running API can read the material. Changing a wrapping key requires a controlled restart and a rewrap pass. Before operating a managed service, replace local key custody with a managed KMS, segregate runtime identities and environments, and exercise independent recovery and incident response. See [the runbook](../CREDENTIALS.md).
