# Individual console access

The [console contract](../contracts/0.1.0/access.json) is versioned separately from the payment SDK. Install [migration 005](../migrations/005.sql) before rolling out a new API or worker. The [decision](adr/0008-individual-access.md) explains how fixture keys and individual sessions coexist.

## Merchant environments

Apply [migration 025](../migrations/025.sql) and upgrade the API, private live service and dashboard together. See [ADR 27](adr/0027-console-environments.md). The access API owns the switch.

1. Read `GET /v1/workspace` with a personal bearer. Each merchant carries `selection`. A new session has `environment: "sandbox"` and `version: 0`. Production availability is `available`, `role`, `disabled` or `restricted`.
2. After explicit confirmation, send `POST /v1/environment` with the same bearer, `Payrako-Person` from `me.person` and this JSON shape. Use the current selection version and `me.session`. The requested environment can be `sandbox` or `production`.

   ```json
   {"merchant":"<merchant id>","session":"<session id>","version":0,"environment":"production"}
   ```

3. The response contains the authoritative selection. Reload the workspace before using the new mode. For personal merchant routes send `Payrako-Person`, `Payrako-Merchant`, `Payrako-Session`, `Payrako-Environment` and the decimal version in `Payrako-Revision`. Send simulations to the sandbox process and production requests to the private live process. The same scope applies to credential and reporting reads. Identity, organization and security settings remain shared.
4. On `409 environment_changed`, discard the old form, reload and ask the user to review the current context. On a lost response, read the workspace first. Never resubmit a financial command in a different mode. Verify current access on a 401 or 403.

Machine integrations keep the original bearer contract. An optional `Payrako-Environment` must match the key. Machine keys cannot use the switch. Older personal sandbox clients that omit all three new scope headers still work on installations without the environment policy. Installations with the live overlay require the updated console.

## Identity

1. Send a JSON POST to `/v1/auth` with `{"action":"request","purpose":"register","email":"person@example.org"}`. Responses are uniform for registered and unregistered addresses. The sandbox uses a local operator mailbox by default. From the deploy checkout run `sh local.sh code` and enter the synthetic address at the prompt. Use the SMTP override only with an approved test mailbox. Local messages have no delivery date and remain ineligible if SMTP is enabled later. The worker makes up to five delivery attempts for SMTP messages.
2. Send `register` to the same endpoint with the email, full name in `name`, a new password of 15 to 128 characters and the eight-digit `code`. A successful registration or `login` returns a personal bearer token. The dashboard keeps it in an HTTP-only, strict same-site cookie. Tokens expire after 12 hours, and at most 12 sessions survive per person. Avoid logging request bodies, responses, authorization headers, cookies or authentication artifacts.
3. Use `GET /v1/workspace` with the bearer token to list the person, active sessions, organizations, allowed merchants and invitations. Treat `permissions` as a display hint. The API enforces permissions for each request. The dashboard includes the expected person ID to fail closed when another tab changes accounts.
4. Use `POST /v1/security` for profile changes, password changes, revocation, logout, authenticator setup, activation, replacement of backup codes and deactivation. Enrollment is bound to one session for ten minutes. Confirm with an authenticator code. Each of the eight recovery codes works once. Store them off-device. A used TOTP time step cannot be replayed. Changing a password or factor rotates the current session and closes others.
5. To recover a password, request purpose `reset` and submit action `reset` with the new password and code. When MFA is on, login, reset and password changes also require a valid `factor`. A reset ends every session. There is no bypass for losing both the device and all recovery codes.

## Organizations and merchants

Use `POST /v1/organizations`. A `create` command provisions an organization and its first merchant atomically. For example, use `{"action":"create","name":"Workshop","profile":{"name":"Central","country":"CI","currency":"XOF"}}`. Currency is the initial analytics preference. The merchant's UUID identifies an independent tenant. Existing fixtures cannot be claimed.

| Role | Scope and authority |
|---|---|
| Owner | All merchants. Appoints administrators, archives and restores, transfers ownership to a current administrator. |
| Administrator | All merchants. Manages profiles, invitations and operational roles, configures routing and performs operations. |
| Operator | One merchant or all. Performs operations and replays failed deliveries. |
| Approver | One merchant or all. Approves payouts initiated by someone else. |
| Viewer | One merchant or all. Reads history and metrics, with no checkout or operator action links. |

Mutations require the organization's current `version`. Competing changes return `stale_version`. Refresh the snapshot before retrying. Invitations expire after seven days. Respond with the organization and invitation IDs from the verified recipient's snapshot. Only the verified recipient can respond. Demotion or removal invalidates outstanding grants by the affected member. Ownership transfer or archival revokes pending invitations.

For existing `/v1` merchant endpoints include `Payrako-Merchant` with the merchant UUID and the personal bearer. A missing or unauthorized scope is refused. A static API key retains its original fixture scope regardless of that header. Suspension blocks new root operations, including scheduled initiations. Workers continue to resolve outstanding operations. Restoring an organization preserves individually paused merchants. Pending funds and history are never removed by membership changes.

## Trust boundaries and retention

The sandbox's PostgreSQL schema stores normalized email, display name, password hash, merchant metadata, grants and audit identifiers. Passwords use asynchronous Argon2id with 32 MiB, three passes and a per-user random salt. Only session digests are stored. Verification codes expire in 15 minutes. Codes and setup keys use the existing sandbox private-value protection, bound to the recipient or enrollment session. Preserve the sandbox secret when restoring data. The worker deletes expired verification messages, invitations, sessions and limiter entries, and purges access history older than 365 days. Profiles and payment attribution last for the sandbox lifetime. Use synthetic identities. Real-person deletion policies, external recovery support and production secrets management require separate review before public use.

The shared request limiter persists in PostgreSQL. Each 15-minute window allows five code requests per address, ten attempts per other authentication action and address, and 120 public authentication submissions per source address. The local dashboard is a shared source. Access operations and security changes have separate per-person limits.

Run `pnpm test` against disposable PostgreSQL. [Access tests](../test/access.mjs) cover concurrent verification, factor replay, reset and revocation, invitation races, restricted scopes, tenant isolation, role transitions, suspended merchants, signed checkout links and payout separation. The legacy and personal paths share the same payment and routing services.

The implementation follows [OWASP password storage guidance](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html), [session management guidance](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html), [password recovery guidance](https://cheatsheetseries.owasp.org/cheatsheets/Forgot_Password_Cheat_Sheet.html) and [MFA guidance](https://cheatsheetseries.owasp.org/cheatsheets/Multifactor_Authentication_Cheat_Sheet.html).
