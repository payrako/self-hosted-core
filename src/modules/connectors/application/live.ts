import type {
  AttemptIdentity,
  LiveResult,
  Dispatch,
  Pending,
  Evidence,
  VerifiedOutcome,
  Webhook,
} from "./ports";

import type { AccessKeys, LiveAccount } from "./live-account";
export type { AccessKeys, LiveAccount } from "./live-account";
export type LookupNotice = {
  renewal?: boolean;
  authorization?: { reference: string; success: boolean };
  eventId: string;
  attempt?: string;
  reference: string;
  amount: number;
  currency: string;
  requestId?: string;
};
export type Outlet = { id: string; name: string };
import type { RecurringGateway } from "./recurring";
export type { LiveResult } from "./ports";
import type { RefundProof, LiveRefundGateway } from "./refunds";
import type { DisputeGateway, DisputeNotice } from "./disputes";
export interface LiveConnector {
  readonly recurring?: RecurringGateway;
  readonly disputes?: DisputeGateway;
  readonly refunds?: LiveRefundGateway;
  readonly id: string;
  readonly flow: "direct" | "hosted";
  readonly methods: readonly string[];
  readonly phonePattern?: string;
  readonly currencies: readonly AttemptIdentity["currency"][];
  readonly minAmount: number;
  stores(keys: AccessKeys, timeoutMs?: number): Promise<Outlet[] | string>;
  reference(identity: AttemptIdentity, method: string): string;
  collect(account: LiveAccount, input: Dispatch): Promise<LiveResult>;
  check(
    account: LiveAccount,
    identity: AttemptIdentity,
    id: string,
    method: string,
  ): Promise<{
    result:
      | Evidence
      | Pending
      | { status: "declined"; reference: string }
      | undefined;
    retry: number;
    reason: string;
  }>;
  /** null rejects unauthenticated traffic. undefined acknowledges a signed, unrelated message. */
  verify(
    account: LiveAccount,
    input: Webhook,
  ):
    | VerifiedOutcome
    | (LookupNotice | RefundProof | DisputeNotice)[]
    | undefined
    | null;
}
