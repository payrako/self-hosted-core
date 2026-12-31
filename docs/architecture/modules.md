# Working on the modular core

Read the [context map](../../CONTEXT-MAP.md) for vocabulary, the [transaction decision](../adr/0004-module-boundaries.md) for ownership and the [system design](README.md) for runtimes, data and failures.

## Dependency direction

```mermaid
flowchart LR
  HTTP[HTTP controller] --> App[Application use case]
  Worker[Worker task] --> App
  App --> Domain[Domain rules]
  App --> Port[Application port]
  Adapter[PostgreSQL adapter] -. implements .-> Port
  PSP[Processor adapter] -. implements .-> Port
  Wiring[Composition root] --> App
  Wiring --> Adapter
  Wiring --> PSP
  Domain --> Kernel[Money and rules]
```

- `src/modules/<name>/domain` contains pure decisions and immutable state transitions. A behavior may consist of a function, a value object or an aggregate. Create only the layers the behavior needs.
- `application` coordinates commands and defines ports. Each use case declares a narrow unit of work. The API and worker invoke the same rules.
- `infrastructure` implements ports. Keep SQL, processor-specific values, network I/O and framework dependencies at the edges. Controllers live in `presentation` and authenticate and parse requests before calling application services.
- `public-api.ts` defines the allowed surface between modules. Only the composition root in [bootstrap](../../src/bootstrap/wiring.ts) binds private adapters from multiple modules. [Nest registration](../../src/bootstrap/api.ts) supplies controllers with concrete use cases. The worker uses the same factories without starting HTTP.
- [V1 schemas](../../src/transport/v1/schemas.ts) preserve request ordering and defaults for existing fingerprints. The HTTP exception filter owns the translation from rule codes to response statuses. Keep request IDs out of the domain.
- The shared kernel contains money in minor units, error and key checks and the unit-of-work contract. PostgreSQL, hashing and telemetry live in `platform`. Keep merchant-specific policy out of both directories.

Run `pnpm architecture` to check imports, including type-only imports, with dependency-cruiser. The CI lint step runs these checks. They catch cycles, private imports, infrastructure in the core logic and database clients in controllers. Review queries and transaction boundaries independently.

## Write path and ownership

| Action | Owner | Atomic work | Outside that transaction |
|---|---|---|---|
| Submit | Payments | Lock request key by merchant and kind. Compare normalized fingerprint. Consume quota for a new root, pin route, persist intent and first event. | No send during acceptance. |
| Reserve | Payments, Refunds | Lock the parent before reading active children, disputes and confirmed provider. Check currency, amount and beneficiary remainder. Persist the child in the submission transaction. | UI actions are a snapshot. Every command rechecks. |
| Send | Execution | Claim queued work and persist the attempt and processing revision. Record each blocked provider as a non-send. | Invoke the selected connector after commit. Never send a second attempt after an uncertain response. |
| Settle | Execution, Payments | Lock the operation, compare expected revision, update its attempt, apply any parent transition and append one event per revision. | The outgoing notification is delivered independently. |
| Receive | Webhooks, Execution | Deduplicate by merchant, source and event. Read the attempt again after taking the operation lock. Record contradictory outcomes for review. | Signature checks precede persistence. |
| Reconcile | Reconciliation | Match tenant, operation, attempt, provider, amount and currency. Confirm a match once. Defer missing or mismatched evidence and record the discrepancy. | Read evidence after committing the lease, then reopen the transaction and check revision and state. |
| Schedule | Subscriptions | Claim the due row, submit a debit with the occurrence key and advance the next local calendar date. | Concurrent workers skip locked rows. |
| Notify | Webhooks | Lease the event, then conditionally record the result by tenant, event and try count in a second transaction. | Delivery is at least once with the same event ID. An exhausted delivery may be replayed once per dead state. |

The operation aggregate is a snapshot with a revision. [Capacity](../../src/modules/payments/domain/reservation.ts) evaluates the parent and existing reservations. The command holds the parent lock until the insert commits. [Lifecycle functions](../../src/modules/payments/application/lifecycle.ts) persist revisions and enqueue notifications in the same unit of work. The database still enforces merchant-scoped identity and one event per operation revision.

Reporting uses read-only PostgreSQL projections on the same database. The query side can join operational data directly, with tenant and currency filters. Reuse the payment view and reservation rules for details. Do not infer a right to act from a read projection.

## Adding a processor

Follow the [connector guide](../CONNECTORS.md) and [catalog decision](../adr/0005-connector-catalog.md). Create the provider under `src/psp/<id>/` and use the public Connectors port. The generated manifest composes only reviewed adapter factories. API and worker configuration control activation. A merchant must also connect the account and select the provider in a rule.

The default v1 artifacts describe Atlas and Boreal. An extended sandbox writes separate artifacts under `dist/contracts/sandbox/`. Drain outstanding attempts and complete all account obligations before disabling an extension or rolling back its binary.

## Compatibility and rollback

The executable commands remain `dist/main.js`, `dist/worker.js`, `dist/db.js`, `dist/fixtures.js --demo` and `dist/contracts.js`. Internal TypeScript paths changed. The SDK and user-facing integration surface are versioned through [OpenAPI](../../contracts/0.1.0/openapi.json), [events](../../contracts/0.1.0/event.json) and [policies](../../contracts/0.1.0/policy.json). [Migration 004](../../migrations/004.sql) adds nullable polling and action columns for asynchronous attempts. Apply it before changing images. Keep the connector catalog unchanged during a mixed-version rollout and enable [direct collections](../JEKO.md) only once the API and workers all support them. Drain these attempts and restore compatible policies before rolling back.

Run `pnpm test` on disposable PostgreSQL with the environment from the [README](../../README.md). The tests cover atomic rollback, a webhook competing with reconciliation, parallel checkouts, partial reservations, independent simulated effects and the authentication boundary on every declared endpoint. Run `pnpm contracts` and `git diff --exit-code -- contracts migrations`.

For a mixed-version drill, compile the preceding modular revision `3c6e53e` or the original pre-modular revision `56b377d34c501653473ac845a5f3baf914196d04` in a separate checkout using its own locked dependencies. Set `CORE_BASELINE_DIST` to the absolute path of its compiled `dist` directory and run `pnpm test:upgrade` in this checkout with the disposable test environment. The drill starts two APIs on ephemeral ports, shares one isolated schema, switches worker versions, compares responses and verifies idempotent replay. It removes that schema on completion.

To undo a local upgrade, stop the new worker, use the previously recorded API and worker image, and keep the existing database volume. Restore both processes together, verify health and run the sandbox smoke check. Reconcile outstanding attempts before investigating failed callbacks. Never recreate a payment to repair its delivery history.
