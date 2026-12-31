# Sandbox integration guide

Use an authenticated server-side client. Bearer API_KEY selects demo. SECOND_KEY selects the isolated second sandbox merchant. AUDITOR_KEY can only approve demo payouts. Never place these keys in front-end bundles.

```sh
base=http://127.0.0.1:4600/v1
curl -sS "$base/operations" -H "Authorization: Bearer $API_KEY" \
 -H 'Content-Type: application/json' -H 'Idempotency-Key: example_order_1001' \
 -d '{"kind":"payment","amount":4900,"currency":"EUR","scenario":"action"}'
```

POST returns the current intent, not settlement. Read GET /v1/operations/{id} until terminal or inspect the signed webhook. For requires_action use the returned link as the token query parameter on the checkout origin. It expires after 15 minutes. Treat unknown as indeterminate. No failover after dispatch. Store a durable idempotency key before each command. Reuse it unchanged for retries. Data is canonicalized by schema and kept for the lifetime of the record. The same key with different input returns 409. Errors carry a correlation ID. Limits apply per API instance.

Use one JSON line per POST /v1/operations. Replace parent values with a UUID. Use a distinct key for each line.

```jsonl
{"kind":"payment","capture":"manual","amount":100,"currency":"JPY"}
{"kind":"capture","parent":"AUTH_ID","amount":70,"currency":"JPY"}
{"kind":"cancel","parent":"AUTH_ID","amount":30,"currency":"JPY"}
{"kind":"refund","parent":"CAPTURE_ID","amount":10,"currency":"JPY"}
{"kind":"transfer","amount":1200,"currency":"KWD","from":"sim_source","to":"sim_destination"}
{"kind":"payout","amount":1000,"currency":"EUR","to":"sim_receiver"}
{"kind":"split","amount":100,"currency":"USD","beneficiaries":["sim_one","sim_two","sim_three"]}
{"kind":"recurring","amount":2000,"currency":"XOF","mandate":"sim_consent"}
```

Amounts are positive safe JSON integers up to 999999999999 in minor units. JPY and XOF use zero decimals, KWD three, EUR, USD, CAD and GBP two. No implicit conversion. Analytics return daily volume as an integer string. Splits give one leftover unit per beneficiary in input order. Refunds consume remaining shares in order under the parent lock. A split is a single atomic simulator effect. No multi-leg real transfer is attempted.

Approve payouts via POST /v1/operations/{id}/approve with the approver credential. POST /v1/operations/{id}/cases accepts action return for a completed transfer or payout, or open, won and lost for disputes. Sandbox cases do not move funds. Disputed or lost payments block new refunds.

POST /v1/schedules with an idempotency key and `{"amount":600,"currency":"EUR","mandate":"sim_consent","first":"2027-06-01T09:00:00Z","timezone":"Europe/Paris","periodDays":30}`. PATCH /v1/schedules/{id} with status paused, active or revoked. Revocation is terminal. Interval arithmetic uses local calendar days. Overdue dates are processed sequentially after resume.

GET /v1/rules returns version and history. POST /v1/rules with expected version and policy as an object or YAML string. Simulate before saving via POST /v1/simulate, with key, request and policy. The allowlisted schema has no loops, functions or scripts. GET /v1/accounts and POST /v1/accounts with provider atlas or boreal and enabled true or false manage simulated connections. Changing providers never detaches a refund from its original PSP.

The webhook signature is timestamp in milliseconds, a dot and hex HMAC-SHA256 over timestamp + dot + raw UTF-8 body. Use the matching tenant secret and a five-minute tolerance. Deduplicate event IDs and process only legal transitions. The receiver is a sandbox fixture. POST /hooks/{tenant} accepts only simulator outcome notifications. Never reuse these sandbox credentials with real PSPs. POST /v1/events/{id}/replay permits only failed outbound events after retries are exhausted.

## Activity and available actions

`GET /v1/activity` returns up to 30 recent delivery records and up to 30 reconciliation cases for the authenticated merchant. Use the optional `status` filter (queued, delivered or dead) for deliveries. Synthetic history and webhook bodies are excluded. To replay a dead event, POST an empty JSON object to `/v1/events/{id}/replay`. This queues the original event ID for delivery, never a new payment. A second replay while queued returns 409.

`GET /v1/operations/{id}` includes an advisory `actions` list. Each item carries a kind and a remaining amount in minor units. Capture and refund accept a positive amount up to that limit. Cancellation must consume the full remainder. The API always locks and rechecks the parent at submission time. Concurrent changes can produce 409. Refresh the detail and review before retrying.
