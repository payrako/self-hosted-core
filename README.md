# Payrako Core

[Install Payrako on a VPS](https://github.com/payrako/self-hosted#quick-start) · [Guide en français](https://github.com/payrako/self-hosted/blob/main/docs/fr.md) · [Apache-2.0](LICENSE)

The default orchestration API and worker serve the sandbox. Start the complete stack from payrako/self-hosted. The server refuses to boot unless PAYRAKO_ENV is sandbox, six separate secret variables are provisioned and PostgreSQL is available. The [console environment selector](docs/ACCESS.md#merchant-environments) opens the selected merchant workspace. Both runtimes keep their own payment handlers and keys.

The [merchant payment API](docs/MERCHANT-API.md) runs in the private live service. Its [OpenAPI contract](contracts/0.1.0/merchant.json) covers machine-created payments, [checkout sessions](docs/CHECKOUT.md), [full and partial refunds](docs/REFUNDS.md) and [recurring payments](docs/SUBSCRIPTIONS.md). Merchant admission is off by default. Configure funding accounts and verify the full flow before allowing live usage.

Personal merchant workspaces can opt into [live Jèko collections](docs/LIVE-COLLECTIONS.md) and [Stripe Checkout and Adyen Pay by Link](docs/HOSTED-COLLECTIONS.md). This separate process uses the same vault interface with a dedicated live keyring and distinct tables. Apply migrations through 023 before enabling it. [The live contract](contracts/0.1.0/live.json) requires personal manager access. See [live disputes and chargebacks](docs/DISPUTES.md) for processor setup, refund holds and opt-in responses. See [live reconciliation and webhooks](docs/LIVE-WEBHOOKS.md) for inbound notifications, status checks and signed delivery to merchant servers.

[Bank payouts and fees](docs/BANK-SETTLEMENTS.md) compares real collection records with imported PSP reports, dated fee schedules and bank credits. It cannot initiate a bank transfer. [Automatic statement sync](docs/STATEMENT-SYNC.md) reads credits and payout evidence from opt-in Qonto, Stripe, Adyen or HTTPS gateway sources. [Cases and alerts](docs/DISCREPANCIES.md) tracks discrepancies, assignments, deadlines and optional signed notifications. [Merchant email and SMS alerts](docs/NOTIFICATIONS.md) support verified recipients, per-channel rules and an independent delivery log. [Delivery reports](docs/ALERT-DELIVERY.md) match authenticated Resend, Brevo, Djosend and Twilio webhooks to tracked submissions.

[Live routing](docs/LIVE-ROUTING.md) supports opt-in Stripe and Adyen selection, preview, adaptive health checks, failover before link creation and a merchant decision log. Existing Jèko direct XOF payments keep their own consent flow.

The separate opt-in [merchant test process](docs/JEKO-MERCHANT.md) can send a real Jèko collection from a private dashboard. It uses an isolated volume and a dedicated entry point. Sandbox routes and workers cannot activate it.

See [individual access](docs/ACCESS.md) for verified accounts, MFA, sessions, invitations, roles, merchant lifecycle and local recovery. The [access contract](contracts/0.1.0/access.json) is separate from the payment SDK. Existing sandbox keys keep their fixture scope.

[Merchant keys and provider credentials](docs/CREDENTIALS.md) documents scoped application access, rotation, local key custody and the [credentials contract](contracts/0.1.0/credentials.json). Provision migration 006 before upgrading. The independent vault keyring is optional for installations that only use the historical demo.

## Working on the core

Start with the [context map](CONTEXT-MAP.md) and [module guide](docs/architecture/modules.md). The API and worker share transaction-scoped ports. The domain is independent of NestJS, the PostgreSQL driver and provider SDKs. The [architecture decision](docs/adr/0004-module-boundaries.md) explains why reservation rules share one payment boundary.

Run `pnpm architecture` to check dependencies. It is also part of `pnpm lint`. To rehearse an upgrade against the previous sandbox, follow the [mixed-version drill](docs/architecture/modules.md#compatibility-and-rollback).

## Adding a PSP

Run `pnpm connector:new zen-pay` and `pnpm connector:check zen-pay` to scaffold and validate an isolated simulator. Start with the [connector guide](docs/CONNECTORS.md) for the adapter ports, merchant activation, extended contracts, sandbox verification and removal procedure. [ADR 0005](docs/adr/0005-connector-catalog.md) records the design.

The optional [Jèko direct payment adapter](docs/JEKO.md) collects simulated XOF payments through an operator redirect or USSD. It uses a local HTTP emulator. The standard catalog is unchanged.

## Local checks

Use Node 24.22 and pnpm 11.20.0. Run `pnpm install --frozen-lockfile --ignore-scripts`, `pnpm lint`, `pnpm typecheck`, `pnpm test`. For tests, provide a disposable PostgreSQL 17 DATABASE_URL allowing CREATE SCHEMA. Generate test-only keys with `eval "$(node test-env.cjs)"` in a local shell without command tracing. Every run creates and drops its own random schema. The test process uses port 0. No PSP credentials required.

For a local sandbox with lasting state set a dedicated DATABASE_URL and stable secret values. Run `pnpm build`, `pnpm migrate`, then `pnpm start` and `pnpm worker` in separate processes. The default API address is 127.0.0.1:4600. PostgreSQL migrations are sorted, checksummed and guarded by an advisory lock. Never edit applied SQL. Back up first, test on a copy, apply additive changes before code, remove old fields in a later release. Roll back compatible application images or restore to an isolated database for review.

## Integration

Read [API examples](docs/API.md), [system design](docs/architecture/README.md) and [operations](docs/operations.md). Run `pnpm contracts` and check the generated files against [OpenAPI](contracts/0.1.0/openapi.json). This is an unpublished development snapshot. Archive a version once released. Detect incompatible changes by diffing the previous released contract and running the consumer matrix before promotion.

Atlas and Boreal are deterministic simulated PSPs. Both support payment, capture, cancel, refund, split, payout, transfer and recurring debit. A simulator reference is not a real bank account. The sandbox Stripe and Adyen adapters remain outside routed execution. Live collections use the dedicated private process and a distinct merchant binding. Never pass live data to the sandbox.

## Catalog billing

See [billing and invoices](docs/BILLING.md) for operator gates, price publishing, signed trial and plan changes, inclusive taxes, PDF generation, encrypted customers and optional payment reminders. See [country taxes, itemized invoices and credit notes](docs/FISCAL.md) for pricing and corrections. See [credit note refunds](docs/CREDIT-REFUNDS.md) for explicit settlement at issue or later. Apply migrations through 023 before starting the live process. Existing subscriptions retain their terms.

## Refund reconciliation

See [refunds, credit notes, statements and bank credits](docs/RETURN-RECONCILIATION.md) for the optional live read model, format examples, alert policies and merchant API. Migration 024 preserves existing grants. No new PSP command is required.
