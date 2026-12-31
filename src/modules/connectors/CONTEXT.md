# Connectors

Describes a processor's capabilities and observable effects.

## Language

**Processor**

The merchant's external provider of a specific payment capability.

_Avoid_ Merchant

**Effect**

Evidence of a movement at the processor, attributed to one attempt, currency and amount.

_Avoid_ Intent

**Connector**

A reviewed factory and immutable descriptor. A local simulator uses the shared ledger. A sandbox adapter translates send, lookup and optional signed webhook messages on a merchant-specific account. Only the process catalog decides which code can run.

**Unknown outcome**

Absence of conclusive evidence after an attempt was committed. Execution keeps the attempt open. Reconciliation may confirm or decline using matching evidence. An unknown result never permits another send.

See [adding a connector](../../../docs/CONNECTORS.md) and the [public API](public-api.ts).
