# Live collections

A **live binding** connects one merchant to a verified store or account at one processor. An operator may replace its credentials, but cannot change accounts while a collection is unresolved.

A **review** identifies the merchant, account, payment method, order, currency and amount that one manager intends to collect. A direct collection also identifies the payer. The review expires and does not initiate a payment. Confirmation authorizes one attempt against the reviewed binding.

A **collection** is a real request to that account. One merchant order may have only one collection across all processors. A missing response is an uncertain outcome. A **hosted link** lets the payer complete a single order on the processor's page. A redirect or a link is never a receipt.

A **notification** can supply a receipt or indicate that a payment needs checking. A **reconciliation** asks about the same attempt without sending another payment. Only matching processor evidence establishes payment. Confirmation describes the provider's payment outcome. Settlement in the merchant's bank account is separate.

A **routed review** binds one published policy version to an ordered set of compatible merchant accounts. A short **preflight** claims the order and checks account availability without creating a link. It can move to an approved backup until the collection is reserved. From that point only the selected connector can supply the receipt. See [live routing](../../../docs/LIVE-ROUTING.md).

A **merchant API request** is a durable claim for one normalized intent. It has its own key attribution and may own a collection or a short preflight. The original unique merchant order remains the final financial guard. The [machine API](../../../docs/MERCHANT-API.md) reuses the collection, routing and webhook services. A matching retry reads current evidence without resubmitting.

[Checkout](../checkout/CONTEXT.md) uses the same MerchantPayments reservation and current-payment projection. Its attachment callback binds a session during the merchant transaction. Every collection entry point checks order availability against open sessions. Only the committed reservation may dispatch, and Checkout cannot mark a payment confirmed.
