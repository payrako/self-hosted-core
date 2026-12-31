# Merchant application keys and PSP credentials

[Contract](../contracts/0.1.0/credentials.json) · [Context](../src/modules/credentials/CONTEXT.md) · [Decision](adr/0009-merchant-credentials.md) · [Account access](ACCESS.md)

The instructions below apply to the sandbox vault. See [live merchant collections](LIVE-COLLECTIONS.md) for real Jèko bindings and the independent live keyring, and [hosted collections](HOSTED-COLLECTIONS.md) for Stripe and Adyen.

Apply [migration 006](../migrations/006.sql) before starting the API and worker. Existing fixture keys remain restricted to their original tenants. No personal workspace inherits a fixture key. The live Jèko trial has its own volume, process and credentials. There is no import from the trial.

## Server integration

The owner or an administrator opens Developers in a personal merchant workspace. Start with read access. Copy a new secret directly into the application's server-side secret manager. It is returned only by issue and rotation, and the console closes the disclosure after two minutes. Losing it requires rotation. Keep the token out of source code, browser storage, URLs, telemetry and shell history.

Pass `Authorization: Bearer <merchant key>` from your server to the existing payment API. The merchant is derived from the key. Omit the user headers. A conflicting merchant header or any person header is rejected. The JavaScript SDK's existing `apiKey` option accepts this key. Use a stable idempotency key per financial intent across rotations. The following local example reads only.

```js
const response = await fetch("http://127.0.0.1:4600/v1/operations", {
  headers: { Authorization: "Bearer " + process.env.PAYRAKO_API_KEY },
  redirect: "error"
})
if (!response.ok) throw new Error("Payment API rejected the request")
```

| Permission | Access |
|---|---|
| read | Required. Lists, details, metrics, account status, capabilities, rules and previews |
| payments | Initiate, capture and cancel a payment. Retrieve customer actions |
| refunds | Submit refunds |
| transfers | Submit transfers, splits and payout requests |
| subscriptions | Recurring charges and schedule management |
| disputes | Dispute commands |
| webhooks | Replay eligible failed events |
| routing | Publish a policy with its expected version |

Machine access excludes approval, member management, changing connected providers, and credential management. A paused merchant or archived organization blocks key authentication. The creator's departure does not silently disable a server integration. Review keys during offboarding. Revocation blocks subsequent use. It cannot undo an already committed payment or a scheduled operation. Cancel those separately when appropriate.

## Administrative contract

Use `GET /v1/credentials` and `POST /v1/credentials` with a personal session and `Payrako-Merchant`. Send `Payrako-Person` for an interactive client to reject stale tabs. Only metadata is listed. Each write requires the current password and, for MFA accounts, a fresh TOTP or unused recovery code. The shared security throttle also applies. Help users refresh state after a conflict. Never retry an uncertain issuance silently.

| Action | Inputs and effects |
|---|---|
| issue | Name, unique scopes including read and 1–365 days. Up to 20 active keys per merchant. Returns ID and secret |
| edit | ID, current version, name and permissions. Applied to subsequent uses |
| rotate | ID, version, new lifetime in days and overlap of 0, 15 or 1440 minutes. Old expiry remains the upper bound. New key keeps permissions |
| revoke | ID and version. Immediate and irreversible, including during overlap |
| store | Provider, version and values. Use version 0 for first setup. Each replacement generates a new encrypted version |
| check | Provider and version. Checks local decryption, binding and profile format. No network call |
| forget | Provider and version. Removes the online encrypted material and disconnects the provider. Revoke separately at the PSP |

The key inventory includes every usable key and the latest 50 records. Last authenticated use is coalesced to one update per minute. The journal returns the latest 50 changes. Key identifiers, prefixes, scopes, actor, timestamps and the provider version are operational metadata. Do not put secrets in names. Audit events and attribution are retained for the sandbox lifetime. Prior ciphertext can survive in backups. Restore and review revocations before re-opening access after recovery.

## Provider profiles and runtime

Stripe accepts test secret keys. Adyen accepts an API key and merchant account for its TEST client. The format alone cannot prove the provenance of an Adyen key. Use only test credentials. Trusted hosted adapter code can call `hostedForMerchant` with a server-selected merchant and provider. Hosted profiles remain outside the routable simulator catalog. No PSP tests contact Stripe or Adyen remotely.

With the Jèko emulator enabled, choose Configure to provision a fresh per-merchant simulator API credential. The server accepts an empty values object and generates this material locally. Connector activation and routing remain explicit. Direct dispatch and lookup resolve the current envelope. Callback authentication is independent of API key rotation, so pending callbacks retain their signing identity. Do not use live Jèko credentials in this sandbox.

Connector authors can declare an optional `credentials` binding in the sandbox adapter. Declare public field names, a strict validator, optional local provisioning and a factory for the merchant-bound adapter. Keep target origins in reviewed server code. Never log the input or return a raw provider response. The infrastructure gateway resolves values before calling the adapter. No transaction spans network I/O.

## Key custody and recovery

Sandbox API and worker use the same separate `PAYRAKO_VAULT_KEYS` keyring or an operator-mounted `PAYRAKO_VAULT_FILE` containing the keyring value. The first entry is the writer. Each entry contains an ID, a colon and 32 random bytes encoded as lowercase hex. Separate entries with commas. Never reuse signing or checkout secrets. The local deploy tool generates and stages the keys. Without the ring, other sandbox paths continue to work and the vault fails closed.

Each encrypted record uses a fresh 256-bit data key and AES-GCM for both data and wrapping. Wrapping-key rotation validates and rewrites only the wrapped keys, in batches of 50. The command is restartable. Keep old keys until all corresponding backups have expired and restoration has been tested. Protect configuration separately from database dumps. For suspected compromise, rotate affected provider secrets at the PSP, replace them in the vault, revoke any exposed API keys and review activity. Rewrapping alone cannot undo disclosure.

The [OWASP secrets management guidance](https://cheatsheetseries.owasp.org/cheatsheets/Secrets_Management_Cheat_Sheet.html), [REST security guidance](https://cheatsheetseries.owasp.org/cheatsheets/REST_Security_Cheat_Sheet.html) and [envelope encryption reference](https://docs.cloud.google.com/kms/docs/envelope-encryption) inform the design. The local implementation uses Node cryptography and PostgreSQL without a Google Cloud dependency.
