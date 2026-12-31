# 0010. Bind live collections to a reviewed merchant store

Accepted for a trusted local installation.

## Context

[Jèko runs production only](https://developer.jeko.africa/docs/getting-started/operation-api). Payrako's existing sandbox processes synthetic payment commands, failure scenarios and retries. A flag on that path could make an automated test submit a real payment. The original local trial trusts a single machine operator and keeps only one receipt. Personal workspaces require independent authorization, credential lifecycles and durable receipts per merchant.

## Decision

Use the same core image and envelope adapter, with a separate Nest entry point, provider registry boundary and live wrapping keys. Migration 007 adds two independent tables. Existing payment, authentication and credentials contracts stay unchanged. The only live adapter installed is Jèko. It shares the direct protocol, fixed HTTPS transport policy and evidence verification with the existing integration. Simulator, worker and SDK credentials have no live grant.

The live process trusts the same identity, organization and merchant records as the console. It rechecks membership and personal session inside merchant-scoped transactions. A lock serializes configuration changes and new attempts. Payments are authorized only at the commit of a reviewed order. Committed sends may finish after a revocation. No lock spans network I/O. A distinct settlement transaction processes a response, a signed callback or a read-only lookup. The first verified terminal transition wins. Credentials owns envelope custody, Live collections owns attempts, and Connectors owns the provider protocol.

An encrypted review is valid in one process for five minutes. It is bound to the manager session, merchant, connector and credential version. The payment ticket becomes the durable operation ID. Unique merchant order references prevent duplicate charges across reviews. Ambiguous requests retain their original ID and cannot fall back to another processor.

## Consequences

The process can be stopped independently. Restarting discards reviews. The ledger and the keys survive restart. No public endpoint, payment, subscription or cloud resource is created by installation. A public HTTPS relay for the exact callback path is a separate operational decision.

The local operator, PostgreSQL administrator, identity service and Docker host are trusted. This setup shares the local database role and the application key used by identity for MFA. Separating the live wrapping key protects against a leaked database dump, not an operator controlling the host. A managed deployment needs restricted database roles, isolated identity and secrets infrastructure, a KMS, hardened ingress, monitoring and an independent operational review. Never resume dispatch from a restored snapshot until the provider ledger is reconciled.
