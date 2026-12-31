# Merchant email and SMS alerts

## Enable a recipient

Upgrade through [migration 015](../migrations/015.sql), then start the private live process and matching dashboard. A new merchant has no channels. Historical demo sessions and merchant API keys cannot configure recipients. Account verification, password recovery and [signed webhooks](DISCREPANCIES.md) retain their own delivery settings.

1. Sign in with a personal owner or administrator account. Select the merchant and open **Reconciliation → Cases and alerts → Email and SMS**. Check the merchant name before entering any credentials.
2. Choose a provider and a sender from the same merchant account. Enter one consenting recipient. Use an international phone number with a leading plus for SMS. Use dedicated, least-privilege credentials and limit spending in the provider account.
3. Select French or English, critical alerts or all priorities, and at least one topic. Available topics are opening and changes (including recurrence and reopening), reminders and escalations, and acceptance and resolution. Claims, internal notes and changes to read state do not send messages.
4. Set a rolling 24-hour maximum of 1–1,000 automated messages per channel. The console starts at critical only, with 100 emails or 20 SMS per channel. This is a submission limit. Multiple SMS segments can cost more than one message. Codes, tests and retries may incur charges.
5. Confirm recipient consent and potential charges, then provide the current password and second factor when enabled. This requests a real code through the selected provider. Enter the six digits within ten minutes. Five wrong attempts require a new code. New matching case events become eligible after verification.
6. Check the log, then send a test if needed. An accepted submission means the provider acknowledged the request. Enable [delivery reports](ALERT-DELIVERY.md) on the verified channel to track subsequent deliveries, bounces and missing reports. Without tracking, check final results with the provider.

## Provider settings

| Channel | Provider | Credentials and sender |
| --- | --- | --- |
| Email | [Resend](https://resend.com/docs/api-reference/emails/send-email), preselected | Sending API key and email address on a verified domain. A stable [idempotency key](https://resend.com/docs/dashboard/emails/idempotency-keys) identifies each job. |
| Email | [Brevo](https://developers.brevo.com/reference/send-transac-email) | Transactional API key and verified sender address. |
| SMS | [Twilio](https://www.twilio.com/docs/messaging/api/message-resource) | Account SID, API key SID and its secret for [API authentication](https://www.twilio.com/docs/usage/requests-to-twilio), plus a provisioned sending number. |
| SMS | [Brevo](https://developers.brevo.com/docs/transactional-sms-endpoints) | Transactional API key and a registered sender, 1–11 alphanumeric characters or up to 15 digits. |
| SMS | [Djosend](https://docs.djosend.com/tutorials/sending-your-first-sms) | API key with `messages:write`, an active destination and sufficient credit. Use the approved `senderNameId` UUID or leave blank if the merchant account permits it. |

Djosend uses [Messages](https://docs.djosend.com/api-reference/endpoint/create-message) with an explicit SMS channel. The adapter sends `x-api-key` and a job-specific `Idempotency-Key`. A successful HTTP 202 must include a recognized SMS acknowledgement and message ID. A [rate limit](https://docs.djosend.com/concepts/rate-limits) delays submission. A missing or ambiguous acknowledgement requires investigation.

## Managing delivery

- Up to 12 distinct channels per merchant. The same address or number cannot be registered twice for one medium within a merchant. Codes and tests have a separate limit of ten requests per merchant per ten minutes and a 60-second cooldown per channel and purpose.
- Pause a channel to stop new automatic sends. Updating rules, pausing, replacing or removing a channel invalidates queued jobs. An in-flight send may still arrive. Resuming does not replay missed events. Replacing credentials or a recipient starts a fresh verification. Removal erases the channel envelope and masked hints. Revoke unused keys at the provider too.
- Filter the log by medium or issues. Review the reason, original case and provider history. A definite failure can be retried up to three times within 23 hours while the same verified channel version is active. Request a new code for failed verification. An uncertain result cannot be manually replayed. Marking an entry reviewed changes the review queue only.
- A worker polls every two seconds with two slots. The transport uses an eight-second deadline, no redirects and a 45-second lease. HTTP 429 uses 30, 120, 480 and 1,800 second backoff, extended by Retry-After with jitter. Only Resend retries ambiguous results automatically within its deduplication window. Automatic retries reuse the same payload and key. Jobs expire after 23 hours. Jobs for suspended merchants and archived organizations are held. Notification failures cannot feed back into the discrepancy detector.
- Inspect `notice_send_unavailable` and `notice_cleanup_unavailable` and monitor the oldest eligible queued job. Hourly batches remove abandoned enrollment material after 24 hours and expire completed job metadata after 90 days. Alert content excludes customer data, amounts, URLs and investigation notes. The case identifier, category, action and severity are sent to the selected provider and recipient.
- All commands use [the private live contract](../contracts/0.1.0/live.json) at `POST /v1/live/settlements/notifications`. `history` and `summary` are reads. Changes require fresh authentication, tenant authorization and a version for existing records. The vault binds the encrypted recipient, sender, secret and pending code to the tenant, provider, channel and key version. The live rewrap routine covers these envelopes. Keep database and keyring backups separate.

## Extension and rollback

To add a provider, extend the allowed channel input and the [adapter registry](../src/modules/notifications/infrastructure/providers.ts), regenerate the contract and the dashboard client, and add local artwork. Verify payloads, failure handling and isolation in `test/notifications.mjs`, `test/live.mjs` and the deploy browser fixtures. Keep destination hosts fixed and validate the provider response before acknowledging a job. See [ADR 0016](adr/0016-notifications.md).

Before rollback, disable tracking, pause channels and check in-flight sends. Stop the live worker and take protected backups. Restore the previous matched images and leave the additive tables intact. Older code produces no email or SMS jobs. Review outstanding entries before starting the upgraded worker again.
