# Routing

Chooses an ordered list of eligible processors before dispatch.

## Language

**Policy**

A published merchant rule with a stable version.

_Avoid_ Decision

**Decision**

The ordered eligible processors, exclusions and evidence frozen for one operation.

_Avoid_ Policy

**Fallback**

Selection of another eligible processor after a proven non-send.

_Avoid_ Retry after timeout

## Live decisions

Hosted collection selection uses the same priority, weight and currency primitives as the simulator. Its inputs belong to a single live merchant and binding version. Technical health measures recent account checks and dispatch uncertainty. The decision freezes eligible accounts and exclusions, including the evidence used for adaptive ranking. Live Collections owns consent, account checks and reservation. See [the decision record](../../../docs/adr/0011-live-routing.md).
