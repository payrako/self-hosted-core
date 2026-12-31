import {
  Catch,
  HttpException,
  type ArgumentsHost,
  type ExceptionFilter,
} from "@nestjs/common";
import type { Response } from "express";
import { z } from "zod";
import { Problem } from "../../shared-kernel/rules";
const statuses: Record<string, number> = {
  forbidden: 403,
  environment_changed: 409,
  billing_disabled: 403,
  invalid_tax: 422,
  tax_rule_unavailable: 409,
  incompatible_lines: 422,
  credit_limit: 422,
  credit_conflict: 409,
  credit_not_paid: 409,
  credit_refund_conflict: 409,
  close_required: 422,
  invalid_amount: 422,
  invalid_trial: 422,
  plan_archived: 409,
  invalid_provider: 422,
  incompatible_plan: 422,
  proration_limit: 422,
  invalid_period: 409,
  invalid_reminders: 422,
  offer_expired: 409,
  billing_conflict: 409,
  subscription_disabled: 403,
  subscription_unavailable: 409,
  unsupported_subscription: 422,
  invalid_subscription_state: 409,
  dispute_unverified: 409,
  dispute_disconnected: 409,
  dispute_disabled: 403,
  dispute_unsupported: 422,
  dispute_expired: 409,
  invalid_dispute_action: 409,
  invalid_evidence: 400,
  evidence_required: 400,
  refund_unsupported: 422,
  refund_unconfirmed: 409,
  refund_disabled: 403,
  refund_review: 409,
  refund_complete: 409,
  refund_pending: 409,
  refund_disconnected: 409,
  refund_capture_required: 409,
  refund_currency: 400,
  refund_amount: 400,
  refund_unverified: 409,
  checkout_disabled: 403,
  checkout_submitted: 409,
  merchant_api_disabled: 403,
  invalid_limit: 400,
  collection_paused: 403,
  mfa_setup_required: 403,
  notice_code: 400,
  notice_secret: 400,
  notice_origin: 409,
  notice_duplicate: 409,
  notice_rate: 429,
  notice_limit: 409,
  notice_expired: 410,
  case_assigned: 409,
  case_destination: 409,
  sync_access: 403,
  sync_account: 409,
  sync_duplicate: 409,
  sync_busy: 409,
  sync_paused: 409,
  sync_limit: 409,
  sync_blocked: 400,
  sync_sequence: 400,
  report_key: 400,
  settlement_duplicate: 409,
  settlement_account: 409,
  settlement_linked: 409,
  settlement_pair: 409,
  settlement_format: 400,
  settlement_amount: 400,
  settlement_currency: 400,
  settlement_unsupported: 400,
  webhook_test_failed: 409,
  routing_disabled: 409,
  live_duplicate: 409,
  live_pending: 409,
  live_provider: 503,
  live_request_id: 400,
  invalid_phone: 400,
  invalid_store: 400,
  vault_unavailable: 503,
  credential_revoked: 409,
  invalid_credentials_format: 400,
  key_limit: 409,
  inactive_key: 409,
  invalid_credentials: 401,
  invalid_code: 400,
  factor_required: 401,
  invalid_factor: 401,
  rate_limit: 429,
  setup_expired: 410,
  invalid_scope: 403,
  ownership_required: 409,
  organization_archived: 409,
  invitation_unavailable: 410,
  already_invited: 409,
  merchant_name_taken: 409,
  already_enabled: 409,
  idempotency_required: 400,
  invalid_request: 400,
  internal_error: 500,
  not_approvable: 409,
  link_unavailable: 410,
  schedule_unavailable: 409,
  not_replayable: 409,
  idempotency_conflict: 409,
  inconsistent_outcome: 409,
  not_found: 404,
  stale_version: 409,
  stale_operation: 409,
  not_refundable: 409,
  not_authorized: 409,
  amount_exceeded: 409,
  missing_confirmation: 409,
  disputed: 409,
  legacy_split_review: 409,
  split_exhausted: 409,
  invalid_idempotency_key: 400,
  tenant_suspended: 403,
  parent_provider_disabled: 409,
  unsupported_parent_operation: 409,
  unknown_connector: 400,
  no_eligible_provider: 409,
  invalid_dispute_state: 409,
  missing_configuration: 503,
  sandbox_only: 503,
  key_reuse: 503,
  unauthorized: 401,
  unknown_tenant: 404,
  invalid_signature: 401,
  invalid_link: 404,
  quota_exhausted: 429,
  invalid_transition: 409,
};
@Catch()
export class Errors implements ExceptionFilter {
  catch(error: unknown, host: ArgumentsHost) {
    const res = host.switchToHttp().getResponse<Response>();
    const request = host.switchToHttp().getRequest<{ url: string }>();
    if (
      request.url.startsWith("/v1/merchant/") ||
      request.url.split("?")[0].startsWith("/v1/checkout")
    ) {
      const status =
        error instanceof HttpException
          ? error.getStatus()
          : error && typeof error === "object" && "status" in error
            ? error.status
            : null;
      if (
        status === 400 ||
        status === 413 ||
        status === 415 ||
        status === 404
      ) {
        res.status(status).json({
          code: status === 404 ? "not_found" : "invalid_request",
          requestId: res.getHeader("x-request-id"),
        });
        return;
      }
    }
    const code =
      error instanceof Problem
        ? error.code
        : error instanceof z.ZodError
          ? "invalid_request"
          : "internal_error";
    res
      .status(statuses[code] ?? 422)
      .json({ code, requestId: res.getHeader("x-request-id") });
  }
}
