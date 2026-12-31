import type {
  Condition,
  Charge,
  Projection,
  Decision,
  DefenseOptions,
} from "../../connectors/public-api";
import { assert } from "../../../shared-kernel/rules";

export type ResponseState = "unknown" | "sent" | "failed" | "none";

export type Docket = Charge &
  Projection & {
    id: string;
    paymentId: string;
    orderId: string;
    provider: string;
    store: string;
    revision: number;
    response: ResponseState;
    decision: Decision["action"] | null;
    createdAt: Date;
    updatedAt: Date;
    conflict: boolean;
  };
export const actionable = (s: Condition) =>
  s === "inquiry" || s === "needs_response";
export function eventView(r: Docket) {
  const {
    id,
    paymentId,
    provider,
    currency,
    amount,
    revision,
    status,
    funds,
    response,
  } = r;
  return {
    id,
    paymentId,
    provider,
    currency,
    amount,
    revision,
    status,
    funds,
    response,
    dueAt: r.dueAt?.toISOString() ?? null,
  };
}
export function summary(r: Docket) {
  return {
    ...eventView(r),
    environment: "live" as const,
    orderId: r.orderId,
    decision: r.decision,
    reason: r.reason,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  };
}
export function verifyDecision(cmd: Decision, options: DefenseOptions) {
  const documents = cmd.documents ?? [];
  if (cmd.action === "accept") {
    assert(
      options.accept && !cmd.message && !cmd.reasonCode && !documents.length,
      "invalid_dispute_action",
    );
    return;
  }
  const reason = options.strategies.find((s) => s.code === cmd.reasonCode);
  assert(reason && (!cmd.message || options.text), "invalid_dispute_action");
  const types = new Set(documents.map((d) => d.type));
  assert(
    documents.every((f, index) => {
      const spec = reason.documents.find((d) => d.code === f.type);
      if (!spec || spec.available) return false;
      if (
        spec.requirement !== "OneOrMore" &&
        documents.findIndex((other) => other.type === f.type) !== index
      )
        return false;
      // The transport validates canonical base64 plus PDF/JPEG signatures.
      return (
        !Buffer.from(f.content.slice(0, 8), "base64")
          .subarray(0, 5)
          .equals(Buffer.from("%PDF-")) ||
        Buffer.byteLength(f.content, "base64") <= options.maxPdfBytes
      );
    }),
    "invalid_evidence",
  );
  if (options.text) assert(cmd.message || documents.length, "invalid_evidence");
  else {
    assert(reason.satisfied || documents.length, "invalid_evidence");
    assert(
      reason.satisfied ||
        reason.documents.every(
          (d) =>
            d.available || d.requirement === "Optional" || types.has(d.code),
        ),
      "evidence_required",
    );
  }
}
export function allowed(r: Docket, now: Date) {
  assert(
    !r.conflict &&
      actionable(r.status) &&
      r.response !== "unknown" &&
      r.response !== "sent",
    "invalid_dispute_state",
  );
  assert(!r.dueAt || r.dueAt > now, "dispute_expired");
}
export function merge(old: Docket, fresh: Projection): Projection {
  if (fresh.status === "review") return fresh;
  // A stale read or notification cannot undo an acknowledged response.
  if (
    old.response === "sent" &&
    actionable(fresh.status) &&
    !actionable(old.status)
  )
    return { ...fresh, status: old.status };
  if (
    old.status === "accepted" &&
    ["closed", "under_review"].includes(fresh.status)
  )
    return { ...fresh, status: "accepted" };
  return fresh;
}
