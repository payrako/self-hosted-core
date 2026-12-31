import type { LiveAccount } from "./live-account";

export type RefundProof = {
  kind: "refund";
  event:
    | "authorized"
    | "captured"
    | "blocked"
    | "accepted"
    | "failed"
    | "reversed"
    | "wake";
  original: string;
  external: string;
  reference: string;
  amount: number;
  currency: string;
};
export type RefundOrder = {
  id: string;
  paymentId: string;
  original: string;
  amount: number;
  currency: string;
  reason: "requested_by_customer" | "duplicate";
};
export type RefundAnswer = {
  status:
    "unknown" | "pending" | "accepted" | "succeeded" | "failed" | "reversed";
  external?: string;
};
export type RefundTarget = {
  id: string;
  attempt: string;
  session: string;
  amount: number;
  currency: string;
  refunded: number;
  captured: string | null;
};
export interface LiveRefundGateway {
  readonly needsCaptureProof: boolean;
  /** Authenticate the original payment. This phase must never move money. */
  prepare(
    account: LiveAccount,
    target: RefundTarget,
  ): Promise<string | undefined>;
  send(account: LiveAccount, order: RefundOrder): Promise<RefundAnswer>;
  lookup?(
    account: LiveAccount,
    order: RefundOrder,
    external: string | null,
  ): Promise<RefundAnswer | undefined>;
}
