# System design and decisions

See the [context map](../../CONTEXT-MAP.md), [implementation guide](modules.md) and [ADR 4](../adr/0004-module-boundaries.md) for the internal module boundaries and upgrade drill.

## Console environments

[ADR 27](../adr/0027-console-environments.md) describes the merchant and session boundary, request revisions, admission and reporting. Changing the console view leaves in-flight work and machine access unchanged.

## Live merchant connections

A separate [live process](../adr/0010-live-collections.md) serves verified merchant administrators. It shares identity and merchant authority with the console, uses live-scoped encrypted bindings, and records reviewed payments in its own ledger. Only the live process receives its keyring. The default API, sandbox credentials and simulator registry cannot trigger live calls.

```mermaid
flowchart LR
 Admin[Personal manager] --> Console[Dashboard]
 Console -->|personal session and merchant| Live[Live collections]
 Live -->|recheck access and pause state| Identity[(Membership and identity)]
 Live -->|versioned envelopes| Vault[(Live provider secrets)]
 Live -->|commit before send| Ledger[(Live collections)]
 Live -->|fixed endpoint| PSP[Jèko]
 PSP -->|signed callback via restricted HTTPS relay| Live
 Live -->|read only reconciliation| PSP
```

## Optional local merchant test

The [merchant test service](../adr/0007-merchant-trial.md) runs only on explicit local activation. It has no connection to the payment worker, sandbox database or the webhook emulator. The dashboard proxies a separate versioned interface.

```mermaid
flowchart LR
 Operator -->|local signed session| UI[Dashboard /jeko]
 UI -->|private token and session binding| Trial[Merchant test service]
 Trial -->|encrypted configuration and receipt| Vault[(Private volume)]
 Trial -->|HTTPS stores, direct request and status| Jeko[Jèko production]
 Operator -->|operator page or USSD| Network[Mobile operator]
```

## Context and trust boundaries

```mermaid
flowchart LR
 Merchant -->|session| Console
 Merchant -->|server key| API
 Shopper -->|expiring capability| Checkout
 Console -->|private bearer| API
 Checkout -->|capability only| API
 API -->|SQL| DB[(PostgreSQL)]
 Worker -->|SQL| DB
 Worker -->|separate commit| Sim[Sandbox PSP ledger]
 Worker -->|direct request and lookup| Operator[Optional local PSP emulator]
 Operator -->|provider signature| API
 Merchant -->|operator action| Operator
 Worker -->|signed event| Sink[Local merchant receiver]
```

## Containers and data

```mermaid
flowchart TB
 subgraph merchant
  browser --> Dashboard[Next dashboard 4601]
  client --> Pay[Next checkout 4602]
 end
 subgraph sandbox
  Dashboard --> Core[Nest API 4600]
  Pay --> Core
  Core --> SQL[(Postgres 17)]
  Job[Worker] --> SQL
  Job --> Sink[Receiver 4618]
  Job --> Fixture[Optional Jèko emulator 4619]
  Fixture -->|signed callback| Core
  browser -->|local operator page| Fixture
  Migrate[Migration job] --> SQL
 end
```

```mermaid
erDiagram
 TENANTS ||--o{ POLICIES : publishes
 TENANTS ||--o{ SCHEDULES : owns
 POLICIES ||--o{ OPERATIONS : pins
 OPERATIONS ||--o{ OPERATIONS : reserves
 OPERATIONS ||--o{ ATTEMPTS : dispatches
 OPERATIONS ||--o{ EVENTS : records
 OPERATIONS ||--o{ REVIEWS : flags
 OPERATIONS ||--o| DISPUTES : tracks
 OPERATIONS ||--o| SIMULATOR_EFFECTS : simulates
```

## State machines

```mermaid
stateDiagram-v2
 [*] --> requires_action
 [*] --> approval
 [*] --> queued
 approval --> queued
 requires_action --> expired
 requires_action --> queued
 queued --> processing
 queued --> failed
 processing --> unknown
 processing --> succeeded
 processing --> failed
 processing --> authorized
 unknown --> authorized
 unknown --> succeeded
 unknown --> failed
 authorized --> captured
 authorized --> canceled
 succeeded --> returned
```

Attempts transition from sent to confirmed or declined. A preflight failure is not_sent. Events move from queued to delivered or dead. An audited replay requeues only a dead event. Disputes move from open to won or lost. They do not rewind a settled operation.

[Direct collections](../adr/0006-direct-collections.md) stay in `processing` while the provider is pending. The sent attempt stores the request reference, encrypted action and polling deadline. Only the merchant operation detail exposes an active action. The phone is encrypted while queued and removed when claimed. The worker can check status without it. The operator callback and lookup share the same settlement path.

## Success, uncertain results, late webhook and restart

```mermaid
sequenceDiagram
 participant M as Merchant
 participant A as API
 participant D as PostgreSQL
 participant W as Worker
 participant P as Simulator
 M->>A: Create with key
 A->>D: TX lock key, reserve, create intent and outbox
 A-->>M: Current status
 W->>D: TX claim row, persist attempt and processing
 W->>P: Send after commit
 alt Known success
 P-->>W: Confirmed
 W->>D: TX settle plus outbox
 else Response lost
 W->>D: TX mark unknown
 else Process lost
 Note over D: Processing durable, no blind retry
 W->>P: Read independent effect after 10 s
 W->>D: TX confirm exact match or flag review
 end
 P-->>A: Late signed event
 A->>D: TX inbox insert, lock intent, advance or flag conflict
 W-->>M: Deliver signed event with stable ID
```

## ADR 1 — PostgreSQL and a modular core

One service image has independent API and worker commands. PostgreSQL leases and an outbox keep writes atomic. Independent services and a queue would need extra recovery logic before there is evidence of contention. Scheduling and dispatch use SKIP LOCKED. API and worker never hold a database lock during remote transport. Delivery is at least once. An indeterminate payment enters reconciliation, never another provider.

## ADR 2 — Distribution and interfaces

Seven Git roots, one server-owned contract, a versioned JS client and an independently packaged React design system. OpenAPI snapshots generate consumer types. Vendor tarballs avoid unapproved npm publication. A graph of arbitrary scripts is intentionally excluded. Ordered decisions cover priority, sticky weighted selection, fee, success, latency and currency rules. Ties follow configured order. Simulator fee and success are in basis points and latency in ms. These are fixed deterministic inputs. For a real metrics service require a five-minute window, at least 100 comparable observations and a snapshot under 60 seconds old before ranking. Fall back to priority on stale or sparse observations. That live metric pipeline is not implemented.

## Capacity assumptions

Budget for 10 accepted operations/s sustained, 100 concurrent retries, API p95 under 250 ms excluding PSP, and recovery review within 30 s. Initial availability target 99.9%, RPO 15 minutes, RTO one hour. These are design targets. One local run with simultaneous retries on the same key measured p95 185 ms, p99 188 ms. It tests contention, not distinct transaction throughput. At three events per ordinary success, 10/s implies 2,592,000 events/day. Benchmark queue age, partitioning and retention before scaling. No HA or SLA is implied.

## ADR 3 — Operation actions and delivery visibility

The detail API projects possible follow-up commands using the same reservation calculation as command execution. A browser may be stale, so only the locked transaction authorizes a new reservation. The activity read model queries indexed delivery and review records in PostgreSQL, scoped to the authenticated tenant. An overview exposes only metadata. Audit records and receipts stay on the server. The private snapshot remains additive for existing checkout and SDK clients.

### Checkout

[ADR 0019](../adr/0019-hosted-checkout.md) documents the merchant server, private payer bridge and personal manager boundaries. The [checkout module](../../src/modules/checkout/CONTEXT.md) pins branding and reserves links. [Live Collections](../../src/modules/live-collections/CONTEXT.md) owns payment effects. See [activation, recovery and rollback](../CHECKOUT.md).
