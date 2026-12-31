# 0014 · Schedule reporting reads separately from payment dispatch

A merchant can authorize automated reporting without giving a collection worker access to bank credentials. Statement Sync owns the source, encrypted reporting material, position, lease and run journal. Settlement Reconciliation owns the monetary interpretation, corrections and audit evidence. The existing keyring wraps dedicated reporting credentials.

We considered fetching reports in the browser or in a payment job. The browser cannot reliably maintain a schedule while signed out. The payment worker would need new privileges and could retry financial actions for a reporting failure. A bounded polling loop in the existing private live process keeps the reporting boundary explicit without operating another queue.

The source is the concurrency unit. A database lease with a unique run ID and version fences cancellation and recovery. The worker checks authority on both sides of network I/O. A single transaction records evidence, run result and position, or retains the position and flags a conflict. A network read may repeat. Unique identifiers and comparison of normalized evidence prevent repeated financial entries. Changes to historical evidence require review.

Consequences include bounded historical windows, a visible waiting state for missing batches, database growth from run history and explicit provider coverage limits. See the [operations guide](../STATEMENT-SYNC.md).
