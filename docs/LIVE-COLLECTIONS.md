# Merchant-owned Jèko collections

For Stripe Checkout and Adyen Pay by Link see [hosted collections](HOSTED-COLLECTIONS.md). Apply migrations through 016 for all live connectors.

Read [the decision](adr/0010-live-collections.md), [migration 007](../migrations/007.sql) and [the live contract](../contracts/0.1.0/live.json). The public sandbox, local simulator, original single-operator trial and personal merchant accounts remain separate. No credentials or operations are automatically transferred.

## Enable

Use the private local stack in payrako/self-hosted. After the sandbox is initialized, run `sh local.sh enable-live` with the same optional profiles as startup. This provisions a dedicated live ring and a private service. When running the Jèko simulator keep `PAYRAKO_SANDBOX_CONNECTORS=jeko` on startup. Local activation alone submits no payment. Existing keys beginning with `prk_test_` cannot authenticate to this process.

The dashboard proxies requests to `/v1/live/jeko` with the personal session and selected merchant. Only a current owner or administrator can use it. Storing, replacing, testing stored credentials, removal and payment confirmation require the password and any enabled second factor. The service allows one active binding per merchant and provider. Suspended merchants may disconnect. No user action can select a base URL or set external authorization headers.

## Connect

Open Developers → PSP vault → Jèko · Real money. Supply the Jèko key ID and key. Discovery reads [stores](https://developer.jeko.africa/docs/getting-started/operation-api) with the new key and issues a short-lived review. Select an accessible store, supply merchant-owned HTTPS return URLs with no query or fragment and optionally a dedicated webhook secret. The store selection and the return URLs apply to future payments. A successful check proves store access only. Plan for `stores:read`, `payments:write` and `payments:read`.

Replacement changes the entire binding. Re-enter the webhook secret if callbacks should continue. Outstanding requests pin the original store even after removal. Restore the same store for further lookup. The vault clears the active ciphertext and operator links on disconnect. Revoke the external secret with the provider as well. Backups may contain previous ciphertext.

## Collect and reconcile

One request is one XOF order for one merchant. Use a stable, non-personal merchant order reference. The default operator limit is 1,000 XOF per request. The operator may explicitly set `PAYRAKO_LIVE_LIMIT` before creating the service. A submitted order reference remains reserved even if rejected. Resolve its outcome before considering a new order.

The [direct API](https://developer.jeko.africa/docs/payments/api-direct) sends `forceProviderDirect: true`, a normalized Ivorian payer number, store ID, a generated reference and XOF times 100 in `amountCents`. Orange, Wave and Djamo permit an allowlisted HTTPS operator link. MTN and Moov display USSD instructions. A missing or unrecognized link is never substituted with a hosted checkout. Action links are encrypted and hidden after 30 minutes or settlement. The full phone number is absent from the ledger. Keep keys, operator URLs, full request bodies and review tickets out of logs.

The service commits an unresolved attempt before the sole outbound POST. A timeout, process interruption, consumed reference or expiry can still precede settlement. Use the original reference to locate the request in Jèko Business. If the request ID is missing, enter it in Find request. The service checks identity, store, operator, generated reference, amount, currency and final transaction. It cannot submit another charge from lookup. The dashboard shows the most recent 25 collections plus all unresolved records.

The background task [reads known payment requests](https://developer.jeko.africa/docs/payments/integration) for up to 24 hours, respecting the provider interval. Manual lookup remains available afterwards. Idempotent callbacks can arrive before the initial reply or after polling stops. When an unresolved order cannot be matched, investigate it with Jèko support. Never treat a browser return as provider evidence.

## Signed confirmations

The dashboard accepts only POST on `/hooks/live/{tenant}/jeko`. The console gives the merchant-specific path. No public relay ships with the local stack. For hosted use, forward only this exact route through trusted HTTPS ingress, with no body transformation, caching, authentication prompts or request logging. Keep all administrative and database routes private. Configure the matching store webhook in Jèko Business and enter its secret in the vault. [Jèko's webhook contract](https://developer.jeko.africa/docs/webhooks/integration) specifies HMAC-SHA256 over the original bytes. The server rejects invalid signatures. Signed events for unrelated requests are acknowledged. A matching successful payment must agree with the saved intent before the state and audit event commit together. Monitor failed deliveries and reconcile unexpected differences.

## Operation and recovery

Back up `deploy/.env.vault-live` separately from PostgreSQL, with the other protected operator material. Test restoration offline. For planned rotation run `sh local.sh rotate-live` with the original profiles. The live service restarts twice. Active reviews expire. The command retains earlier keys, authenticates existing records and rewraps data keys in bounded batches, including pending action links. Keep all generations needed for backups. If interrupted, preserve the file and rerun the same command. A missing keyring must be restored before reopening access.

To roll back, close admission, resolve ongoing work, stop the live process, remove the live Compose override from the running stack, and start the previous application versions with the additive tables intact. Preserve the encrypted records and keys. Keep live services offline during restoration and compare all subsequent provider activity before enabling new sends.

The [offline suite](../test/live.mjs) uses the production adapter with an injected transport. It exercises PostgreSQL, reauthentication, rotation, competing confirmations, manual recovery, signature verification and restart without contacting Jèko. Real provider acceptance and public callback delivery require separate verification with merchant consent.
