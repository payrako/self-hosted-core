# Keep reservations within the payment consistency boundary

Use a modular monolith with a shared PostgreSQL unit of work. Refunds and transfers own separate rules within Payments because an independently committed reservation could overspend the same parent during concurrent captures, cancellation, refunds or disputes. Keep the API and worker independently runnable and isolate processor I/O between two commits.

## Consequences

Each use case declares the ports it needs. Composition binds related adapters to one client. Read projections may join across tables, while state changes must follow the owner's commands. A future service split would require an explicit reservation protocol and recovery tests before moving this boundary.
