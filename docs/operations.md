# Threat model and runbook

| Signal or threat | Control and response |
|---|---|
| Cross-tenant reads, role escalation | Isolated demo keys and [individual merchant scopes](ACCESS.md), current membership checks, tenant-bound queries and separate payout authorization. Rotate environment secrets and restart after compromise. |
| Unknown older than 30 seconds | Inspect attempts and simulator effects. Retain all evidence. Never resend on another provider until the outcome is established. |
| Forged event or SSRF | Verify raw HMAC, timestamp and event ID. Fixed local sink, no merchant URL, no redirects. Reject malformed event bodies. |
| Dead event or backlog over 1000 | Inspect receiver health and secrets. Resolve cause then use audited dead-event replay. Consumers deduplicate stable IDs. |
| Reconciliation discrepancy | Compare amount, tenant, reference, provider and currency. Investigate the review row. No automatic compensation. |
| API latency p95 over 250 ms | Inspect pool saturation, pending age and database query plans. Add worker capacity only if there is measurable contention. |

GET /v1/metrics supplies tenant counters. Set OTEL_EXPORTER_OTLP_ENDPOINT only for an approved collector to export request spans, latency and worker failures. No collection endpoint is enabled by default. No request bodies or credentials in application logs. Sandbox policy is synthetic data only. Pause a managed merchant from Settings to stop new initiations. Only fixture tenants require operator intervention. Existing operations, scheduled resolution, refunds and webhooks remain addressable. Export operation pages via before cursor. Never expose the local Compose ports to the Internet.

Before live traffic, validate organization identity, MFA, key vault and rotation, retention and deletion schedules, dispute evidence, network egress, real report import, fraud and incident response. Review data protection, PCI scope, regional authentication requirements and consent with qualified specialists per market. No regulatory certification. Review [Stripe errors](https://docs.stripe.com/error-low-level), [Stripe webhooks](https://docs.stripe.com/webhooks), [Adyen idempotency](https://docs.adyen.com/development-resources/api-idempotency/) and [OWASP SSRF](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html).

Connector references checked 2026-12-29. Stripe SDK 23.4.0 uses [Checkout Sessions](https://docs.stripe.com/api/checkout/sessions/create) and [refunds](https://docs.stripe.com/api/refunds/create). Adyen SDK 32.3.0 uses [Checkout test sessions](https://docs.adyen.com/api-explorer/Checkout/latest/post/sessions) and [captured payment refunds](https://docs.adyen.com/online-payments/refund/). Before activating another PSP, implement SandboxConnector outside domain, validate currencies and identifiers, add capability and request fixtures, test lost responses, provider signature verification and status retrieval. Keep test adapters disconnected until those checks pass.
