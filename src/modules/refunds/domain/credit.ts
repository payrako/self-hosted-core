export type Approval = {
  provider: string;
  capturedAmount: number;
  paymentId: string;
  currency: string;
  amount: number;
};
export type RefundSummary = {
  id: string;
  environment: "live";
  creditNoteId?: string;
  reference: string;
  paymentId: string;
  provider: string;
  currency: string;
  amount: number;
  reason: "requested_by_customer" | "duplicate";
  status:
    "unknown" | "pending" | "accepted" | "succeeded" | "failed" | "reversed";
  revision: number;
  createdAt: string;
  updatedAt: string;
};
export type Eligibility = {
  otherFlow?: true;
  remaining: number;
  blocked:
    | "unsupported"
    | "unconfirmed"
    | "review"
    | "pending"
    | "complete"
    | "disconnected"
    | "capture_required"
    | "disabled"
    | null;
};
export type Proof = {
  tenant: string;
  paymentId: string;
  provider: string;
  store: string;
  currency: string;
  session: string;
  attempt: string;
  accountVersion: number;
  version: number;
  refunded: number;
  captured: string | null;
  amount: number;
  original: string;
};
export interface CreditRefunds {
  eligibility(id: string): Promise<Eligibility>;
  history(ids: string[]): Promise<Map<string, RefundSummary[]>>;
  prepare(input: Approval): Promise<() => Promise<Proof | undefined>>;
  reserve(
    input: Approval,
    note: { id: string; number: string },
    attempt: number,
    proof: Proof,
  ): Promise<() => Promise<void>>;
}
