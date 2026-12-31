# Adding a sandbox payment processor

A connector translates one merchant's attempt into a provider request and translates the result back. Execution owns attempts. Payments owns balances between an authorization and its captures or refunds. Payrako holds no merchant funds. This build supports local simulation and test accounts only.

For a direct payment adapter with a local HTTP service, signed callbacks, polling and operator actions, see the [Jèko walkthrough](JEKO.md).

## Try a third processor

[Cobalt](../src/psp/cobalt/index.ts) already ships as an optional simulator. It handles automatic payments and refunds in EUR and USD. The default catalog routes only to Atlas and Boreal. Stripe and Adyen remain outside sandbox routing. See the [live hosted adapters](HOSTED-COLLECTIONS.md) for merchant-initiated links.

From the core repository, run the following with the locked dependencies installed.

```sh
pnpm connector:check cobalt
PAYRAKO_ENV=sandbox PAYRAKO_SANDBOX_CONNECTORS=cobalt pnpm contracts
```

The check builds the application, activates one reviewed factory in a child process and validates descriptors, commands, rules and event identifiers. It makes no provider calls. Extended schemas go to `dist/contracts/sandbox/`. The tracked [v1 snapshot](../contracts/0.1.0/openapi.json) stays unchanged. Omit the variable to regenerate the default snapshot.

Three decisions are independent.

1. **Operator** — Build one image, use it on the API and every worker, and set `PAYRAKO_SANDBOX_CONNECTORS=cobalt` on those processes before startup. A comma-separated list selects multiple installed providers. Unknown names, duplicate entries, invalid capabilities and out-of-range metrics stop startup. Enable extensions only after every process supports this catalog.
2. **Merchant** — Open Connectors and connect Cobalt, or send `POST /v1/accounts` with `{"provider":"cobalt","enabled":true}`. This changes only the authenticated merchant. Connecting does not change the route.
3. **Routing owner** — Add the provider to a draft in Routing, move it up and simulate EUR and JPY before publishing. The API equivalent is `POST /v1/simulate` with a key, rule and command. Publish with `POST /v1/rules` using the version returned by `GET /v1/rules` as `expected`. Refresh on a version conflict.

For a preview that dispatches nothing, send this JSON to `/v1/simulate` with the merchant test bearer token.

```json
{
  "key": "order-001",
  "policy": {
    "schema": 1,
    "strategy": "priority",
    "order": ["cobalt", "atlas", "boreal"],
    "fallback": true
  },
  "request": { "kind": "payment", "currency": "EUR", "amount": 4900 }
}
```

A connected Cobalt leads the EUR preview. Changing the currency to JPY or requesting manual capture excludes Cobalt as `unsupported`. Binding a payment to an ineligible provider prevents dispatch. A refund stays on the original processor even after a rule change. Disconnecting it blocks that refund.

For the weighted strategy, an optional `weights` object must provide one positive integer for every name in `order`, totaling 100. For example, `{"cobalt":50,"atlas":30,"boreal":20}` redistributes traffic 60/40 across Atlas and Boreal when Cobalt is unavailable at planning. Without explicit weights the original pair uses the v1 `atlasWeight` calculation. Extended routes split the 100 deterministic buckets across eligible providers. Currency overrides still take priority. Use the preview key as the payment idempotency key to reproduce the same bucket. The policy version, metrics and route are saved at admission.

## Create a connector

```sh
pnpm connector:new zen-pay
pnpm connector:check zen-pay
pnpm lint
```

Only `src/psp/zen-pay/index.ts` and the generated [installed catalog](../src/psp/installed.ts) change. The initial implementation is a local simulator. Edit the factory and add local files for provider translations and tests. Use 2–32 lowercase ASCII letters, digits and hyphens starting with a letter. The folder, catalog key and descriptor ID must match. Run `pnpm connectors:sync` after manually adding or removing a directory. Commit the generated catalog with the adapter. Lint rejects stale catalogs and imports of another adapter, internal business modules or PostgreSQL.

The factory exports a default function returning a [Connector](../src/modules/connectors/application/ports.ts). It must have no I/O during module evaluation or construction. Each declared operation must work in every declared currency. Use the smallest supported set. Include both capture and cancel for manual authorizations. Metrics are integer cost and success rates in basis points and latency in milliseconds. Values are configured estimates.

## Implement a provider test account

Change the descriptor to `mode: "sandbox"`, add `timeoutMs` between 1 and 30000, and implement these functions. Use the public types from `../../modules/connectors/public-api`. See [the test fixture](../test/extension.mjs) for an example of all three ports. Its signature protocol belongs to the test fixture.

| Port | Input | Obligations |
| --- | --- | --- |
| `send(dispatch, signal)` | Merchant, operation UUID, attempt UUID in `id`, provider, amount in minor units, currency, command and optional `parentReference` | Select the merchant's configured test account. Use the attempt ID as the provider idempotency key. Use the parent reference for captures, voids and refunds. Return a confirmed reference, a definitive decline, a pending request or an unknown outcome. |
| `lookup(identity, signal, providerReference?)` | The original attempt identity and any saved request reference | Read provider evidence without issuing a new payment. Verify the provider's metadata, amount and currency independently. Return terminal evidence including all six identity fields, a pending request with the same reference or `undefined` for inconclusive evidence. |
| `verifyWebhook(request, signal)` | Raw JSON bytes, headers, tenant and processor from the URL | Optional. Validate the provider signature, freshness, account and terminal event with the provider's supported verifier. Return the authenticated tenant, provider, operation UUID, attempt UUID, amount, currency, stable event UUID and outcome. A success includes its reference. Reject missing or invalid proof. |

For asynchronous acceptance return `{status:"pending",reference,retryAfterSeconds,nextAction}`. The optional action is a validated operator redirect or a USSD instruction. Persist the request reference and next polling deadline across worker restarts. A direct rail declares `direct.methods` and `direct.phonePattern`. Only explicitly bound payments may use the rail. Include the signed operator in the verified outcome as `paymentMethod`. Set `webhookAck: 200` when required by the provider.

Use `{status:"confirmed",reference:"pay_123"}`, `{status:"declined"}` or `{status:"unknown"}` for dispatch. A timeout, transport exception or malformed response is inconclusive. Forward the abort signal to the HTTP client, enforce sandbox hosts and disable implicit request retries. A confirmed reference is a non-sensitive identifier of 1–255 characters matching [the shared schema](../src/platform/reference.ts). Keep signed event IDs stable across retries. If the provider cannot supply the evidence needed for a callback, omit the verifier and reconcile by lookup.

The API mounts `POST /hooks/{tenant}/{provider}` only when at least one active adapter supplies a verifier. The original `POST /hooks/{tenant}` accepts Payrako-signed events only for local simulators. A native callback must match the authenticated account and stored attempt. Duplicate receipts settle once. A mismatched amount, currency or operation is rejected.

Trusted adapter code runs inside the application process. Review it like any other dependency. Never load URLs, packages or filesystem paths from merchant requests. Keep test credentials in server-side, merchant-scoped configuration. Do not accept raw card data, return secrets in references or log raw processor messages. This sandbox has no production credential vault.

## Failure handling and removal

- The worker commits a single sent attempt before calling a provider. Only a proven non-send can advance to the next processor. A timeout leaves the attempt unresolved and cannot start a second debit.
- Lookup runs outside database transactions. A second transaction checks the operation revision, state and pending attempt, then matches merchant, operation, attempt, provider, amount and currency. Missing or inconsistent evidence opens a review. A callback that settled concurrently is preserved.
- The simulator ledger covers local effects. Remote test processors require their own evidence. Review cases in merchant activity. Never retry an uncertain payment under a new key.
- Before removing a provider, publish a rule without it, stop new traffic and keep the account and factory available for pending actions, refunds, callbacks and reconciliation. Remove it from every merchant and the operator list only after all obligations expire. Never reuse an ID for a different processor or switch a simulation to a different ledger while obligations remain.
- Revert to the original binary only with compatible current policies and accounts. Historical operations retain their saved routes. A newer API can read and replace a policy containing a retired provider. Older clients only understand the original identifiers.

Run the [database tests](../README.md#local-checks), `pnpm connector:check <id>`, provider-specific tests against a fake transport, and the [mixed-version drill](architecture/modules.md#compatibility-and-rollback) before sharing a new build. Validate the generated extended OpenAPI schema with consumers. The default JS SDK accepts additional provider names as an explicit generic type parameter.
