# 0011 · Route a merchant collection before dispatch

Accepted for the optional live process. See the [operating guide](../LIVE-ROUTING.md).

## Context

Stripe Checkout and Adyen Pay by Link can each mint a single-use hosted URL in EUR or USD. Their idempotency keys have independent scopes. A merchant order can be payable twice if the second provider is contacted after a lost creation response. [Stripe documents indeterminate outcomes](https://docs.stripe.com/error-low-level). [Adyen describes retry signals and reuse of the same key](https://docs.adyen.com/development-resources/api-idempotency/). A cross-provider attempt cannot inherit either guarantee. Jèko direct collections include a payer and a chosen operator in XOF and have no equivalent second route.

## Decision

Keep the decision in Routing and the order lifecycle in Live Collections. Reuse the pure weight, priority and currency rules, the current manager grant, the merchant vault and the existing collection reservation. Live measurements and policies have their own storage. The simulator and its application keys have no path to a live dispatch.

The operator adds an explicit policy for one merchant. A review fixes the eligible accounts, versions, order, strategy evidence and amounts before consent. Check a candidate with a nonfinancial capability request outside the transaction. Recheck membership, suspension, review bindings, policy version and claim before committing the selected collection. A technical failure before sending permits only the next reviewed candidate. A credential failure or unexpected account stops this review.

A short transaction takes a merchant advisory lock for each admission or change. One partial unique index claims an order during preflight. A crashed claim expires after a minute. The next admission retires the expired row and a late probe cannot dispatch. Final selection, permanent collection reservation and audit commit together. Both manual and routed sends honor the same merchant order constraint. The application never holds a database transaction over a PSP request.

## Consequences

A sequential check adds latency up to three seconds per provider. Its result indicates current access, without guaranteeing link creation, payment or settlement. A committed order stays pinned even if the process crashes before sending. Operators must investigate unknown outcomes at the chosen provider. Switching after a timeout, creating parallel links, and retrying via a second acquirer would compromise the single-order invariant.

The local review cache requires a single live replica. The journal, health samples and policy revisions survive a restart. A future replicated service will need shared review storage and a reviewed key custody model. Any new route family requires equivalent payer consent, currency and method semantics.
