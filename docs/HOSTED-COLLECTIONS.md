# Merchant-owned Stripe and Adyen collections

The [live contract](../contracts/0.1.0/live.json) adds `/v1/live/stripe` and `/v1/live/adyen`. [Jèko direct payments](LIVE-COLLECTIONS.md) retain their endpoint and XOF units. The sandbox API, worker, SDK, rules and public simulator checkout remain separate. The live process supports one-off collections. Refunds, manual capture, settlement and disputes remain with the processor.

For automatic selection between compatible accounts see [live routing](LIVE-ROUTING.md).

## Access and keys

Start a private stack as described in payrako/self-hosted. Apply migrations through [016](../migrations/016.sql) before starting the application. Enable the optional live service with `sh local.sh enable-live` using your existing sandbox profiles. Keep the console private. Use a personal owner or administrator session, select the merchant and open Developers → PSP vault. Choose the real-money entry for the intended processor.

Use separate credentials for each merchant, processor and environment. The initial account lookup contacts the production processor. It creates no payment and proves only the permissions exercised. Confirm the displayed account, enter your HTTPS return page addresses without query strings or fragments, and save with a fresh password and second factor if enabled. Reviewing, connecting, checking and replacing a binding never sends a payment. A suspended merchant can disconnect.

| Integration | Credentials and access | Read-only discovery | Hosted collection |
| --- | --- | --- | --- |
| Stripe Checkout | Prefer a [restricted live key](https://docs.stripe.com/keys) with access to the current account, Checkout Session creation and retrieval, and PaymentIntent reads. The form accepts `rk_live_` or `sk_live_`. Supply a success and a cancellation URL. | `GET /v1/account` requires charges enabled. Check the account ID. | [Create a session](https://docs.stripe.com/api/checkout/sessions/create) in payment mode. [Retrieve the session](https://docs.stripe.com/api/checkout/sessions/retrieve) with the PaymentIntent expanded. Both complete and paid are required. An open session with a declined card may still be retried by the payer. |
| Adyen Pay by Link | Supply a dedicated live API key, Merchant Account and the [live prefix](https://docs.adyen.com/development-resources/live-endpoints/) only, without scheme, domain or path. The credential must have access to Checkout payment methods and [Pay by Link](https://docs.adyen.com/unified-commerce/pay-by-link/create-payment-links/api/) for that account. Supply a return URL. | `POST /paymentMethods` with that merchant must return at least one method. | Create a single-use link and [check its status](https://docs.adyen.com/api-explorer/Checkout/72/get/paymentLinks/_linkId_) on Checkout v72. A completed link appears as authorised. Verify capture and settlement separately with Adyen. |

The adapter selects the endpoint. Custom checkout domains are outside the current allowlist. Protect links, remote IDs, signing keys and raw payloads from logs, screenshots and telemetry. The checkout belongs to the provider. Payrako never needs the customer's card number or security code.

## Confirm and recover

Enter a unique non-personal order reference, EUR or USD and a decimal amount. The API accepts integer cents. The minimum is 50 and `PAYRAKO_HOSTED_LIMIT` defaults to 1000 cents per collection. The Jèko limit is independent. A review expires after five minutes or on restart. Check the receiving account, order and total, tick the consent box and reauthenticate. Confirmation creates a real link. Share only with the intended payer. The console hides the link after 30 minutes at most. A hidden link might still work at the processor. Revoke it there if necessary.

Live Collections reserves the merchant order across processors before sending, submits the attempt ID as the PSP idempotency key and never replays a financial request on timeout. A browser return cannot confirm a payment. A failed or missing response leaves the order reserved. Check the processor dashboard using the generated reference. If necessary, enter the matching `cs_live_…` session or `PL…` link ID in Find request. This runs a read, with identity, amount, currency and merchant checks. Reconcile with the processor before considering a different order. Never switch processors to retry an uncertain payment.

Known requests are polled for up to 24 hours. Manual checks remain available. A matching signed notification can prompt another hour of checks. If a processor returns an unfamiliar link domain, no link is shown. Do not relax the allowlist without verifying the receiving account and provider documentation.

## Optional notifications

The local stack exposes no public relay. For a separately secured installation, expose only the exact HTTPS POST path shown for that merchant and processor. Preserve raw JSON and the signature header through ingress. The dashboard limits uncompressed payloads to 64 KiB. Disable request logging and caching. Monitor non-2xx deliveries and unmatched or ageing attempts.

- Stripe uses the endpoint's `whsec_` secret and [Stripe-Signature over the original bytes](https://docs.stripe.com/webhooks/signature). Subscribe to `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed` and `checkout.session.expired`.
- Adyen uses a Standard JSON webhook with [HMAC verification](https://docs.adyen.com/development-resources/webhooks/secure-webhooks/verify-hmac-signatures/) and a dedicated 64-character hexadecimal key. Include AUTHORISATION. The optional payment link ID in additional data is a lookup hint outside the Standard signature.

Both handlers schedule authenticated reads. Neither treats a webhook identifier as payment evidence. Polling works without a signing key.

## Upgrade and recovery

Stop live intake before migration. Take independent protected backups of PostgreSQL, operator configuration and all live keyring generations. Migration 008 requires an exclusive lock on the two live tables. Existing UUIDs become their text representation. New hosted IDs are encrypted and indexed by digest. Link ciphertext expires separately. A single live replica holds short-lived reviews. Durable attempts and encrypted references survive restarts.

Use `sh local.sh rotate-live` with the same profiles to rewrap credentials, links and hosted IDs. Keep the previous keys for old backups. When replacing a binding, re-enter the webhook secret to retain notifications. Unresolved orders pin the account, including after removal. Disconnecting clears active credentials and links, but cannot revoke the provider key or cancel remote payments. Revoke old material at the provider. Restore access to the same account to reconcile open attempts.

For rollback stop admissions, reconcile outstanding work and keep live processing offline. Restore the last compatible application images with live disabled and preserve the upgraded tables. Do not cast hosted identifiers to UUIDs. Before resuming, verify all processor activity since the backup. The [offline tests](../test/live.mjs) exercise the actual adapters with injected transport and PostgreSQL. Provider acceptance, real authorisation and public callback delivery require a separate merchant validation.
