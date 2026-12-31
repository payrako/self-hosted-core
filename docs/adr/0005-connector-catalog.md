# 0005. Compile reviewed PSP factories into a sandbox catalog

Accepted for the modular sandbox.

## Decision

Trusted factories live in `src/psp/<id>/`. The generated manifest contains literal module paths. Startup selects factories once and snapshots their descriptors. The operator decides what can be loaded, the merchant decides which accounts to connect, and a versioned rule chooses eligible processors. This preserves the default two-provider v1 contract and existing payment fingerprints.

Connectors owns capability and translation contracts. Routing reads immutable metrics and exclusions. Execution commits the attempt before dispatch. Reconciliation reads evidence outside row locks and rechecks the current revision before settlement. Only Payments owns state transitions. Webhooks authenticates receipts using the selected adapter and delegates settlement to Execution.

## Alternatives

A per-provider switch would spread each integration across controllers, workers and policy validation. Runtime plugin discovery would make rollout depend on mutable filesystem state. A service per PSP would add network failure modes and independent releases to a sandbox with one deployment unit. A generated manifest gives reviewable changes and one reproducible build.

## Consequences

Adding an integration requires a build and coordinated API and worker rollout. Adapter code is trusted in-process code. A deadline bounds the wait while actual cancellation requires the transport to honor its signal. Public v1 keeps its two identifiers. Extended contract artifacts are generated separately. Existing hosted-only adapters remain outside payment dispatch. See the [integration guide](../CONNECTORS.md) for activation, verification and withdrawal.
