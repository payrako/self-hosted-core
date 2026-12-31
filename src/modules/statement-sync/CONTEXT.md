# Statement synchronization

A source is an explicit merchant authorization to read one stream of bank credits or processor payouts. It binds a reporting credential, an origin, a position and a schedule. It never grants payment privileges. A run leases one source and reads a bounded complete window. A lease is a fencing token. Pausing, revoking, rotating or reclaiming invalidates the old run.

Settlement reconciliation owns the imported facts. It validates, deduplicates and records them atomically with the run result and the next position. A later change flags the original evidence for review. A retired entry cannot silently come back from the next poll. Live collections, the sandbox and the payment routing engine receive no instructions from this context.
