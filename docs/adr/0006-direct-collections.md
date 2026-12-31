# 0006. Track direct collections on the original attempt

Accepted for the local sandbox.

## Decision

A direct collection explicitly selects a processor and method. Routing excludes direct processors from unbound payments and excludes other processors when payer data is present. Only the adapter knows how to issue the provider request, verify a receipt and translate an operator action. The catalog describes supported methods and the validation pattern. No merchant input may change the endpoint, return URLs or direct mode.

A pending result keeps the operation in `processing` and the attempt in `sent`. The attempt records the provider request ID, the next eligible lookup time and an optional encrypted action. A signed success and a status lookup compete under the same operation lock. Neither path repeats the debit. An unresolved result can still settle later.

## Alternatives

The existing `requires_action` state precedes dispatch and issues a Payrako checkout capability. Reusing it for provider acceptance would allow a second dispatch. Treating acceptance as a timeout would discard the action and the provider's polling deadline. Adding a provider-specific operation state would leak processor behavior into every client. The generic pending result keeps both existing checkout semantics and the public state machine intact.

## Consequences

Migration 004 must precede the rollout. API and worker share stable sandbox keys. A provider without a documented test environment requires a local transport and independent emulator. This exercises the wire contract, authentication and recovery paths while leaving live interoperability unverified. See [Jèko](../JEKO.md) for the first implementation.
