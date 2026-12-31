# 0007. Keep live merchant tests outside sandbox routing

Accepted for an optional, single-user, local test tool.

## Context

The sandbox exposes seeded demo merchants, automatic workers, retry drills and synthetic payment outcomes. A real PSP connection inside this catalog could turn a simulation or a replay into a charge. [Jèko provides a single production environment](https://developer.jeko.africa/docs/getting-started/operation-api).

## Decision

Use a separate process from the same core image. The sandbox entry points retain their existing startup guard. The standalone merchant process refuses the sandbox database and requires its own environment, service token and encryption key. Only the loopback dashboard joins both Docker networks. The merchant process exposes no host port. A fixed HTTPS transport and the shared direct-payment protocol keep processor-specific rules together. The payment worker never receives merchant credentials.

The encrypted SQLite record contains a single store configuration and the most recent receipt. SQLite provides an atomic durable commit without sharing the demo database or provisioning another database server. Synchronous transactions are short and serialized. No transaction spans an external call. A revision check prevents stale writes. A separate journal records local state transitions without request bodies. The checkout keys, mock webhook secret and sandbox API keys play no part.

Before dispatch, commit an unresolved attempt. A crash can leave an unresolved marker even if the request never reached Jèko. This conservative choice blocks a duplicate debit. Confirmation requires a new session-bound review and explicit consent. A read-only lookup can reconcile the saved attempt. The provider origin and operator origins are fixed in code.

## Scope

This design deliberately assumes one trusted operator and one local instance. Anyone controlling the machine, Docker daemon or dashboard password is trusted. It provides no hosted multi-merchant isolation, public callback endpoint or high availability. For shared hosting use per-merchant authorization, managed secret storage and a reconciliation plan independent of the browser. See the [operating guide](../JEKO-MERCHANT.md).
