import type { LiveAccount } from "./live-account";

export type DisputeNotice = {
  kind: "dispute";
  eventId: string;
  event: string;
  external: string;
  original: string;
  amount: number;
  currency: string;
};
export type Charge = Pick<
  DisputeNotice,
  "external" | "original" | "amount" | "currency"
>;
export type Condition =
  | "inquiry"
  | "needs_response"
  | "under_review"
  | "reversed"
  | "accepted"
  | "won"
  | "lost"
  | "closed"
  | "review";
export type Projection = {
  status: Condition;
  funds: "unreported" | "withdrawn" | "reinstated";
  reason: string | null;
  dueAt: Date | null;
};
export type DisputeReading = Charge & {
  paymentId: string;
  attempt: string;
  session: string;
  total: number;
  status: Condition;
  reason: string | null;
  dueAt: Date | null;
  staged: boolean;
};
export type DefenseStrategy = {
  code: string;
  satisfied: boolean;
  documents: {
    code: string;
    requirement: "Required" | "OneOrMore" | "AlternativeRequired" | "Optional";
    available: boolean;
  }[];
};
export type DefenseOptions = {
  accept: boolean;
  text: boolean;
  maxPdfBytes: number;
  strategies: DefenseStrategy[];
};
export type Decision = {
  action: "accept" | "defend";
  reasonCode?: string;
  message?: string;
  documents?: { type: string; content: string }[];
};
export type DisputeResult = {
  outcome: "sent" | "failed" | "unknown";
  status?: Condition;
};
export interface DisputeGateway {
  project(events: string[], reading?: DisputeReading): Projection;
  read?(keys: LiveAccount, charge: Charge): Promise<DisputeReading | undefined>;
  options(
    keys: LiveAccount,
    charge: Charge,
    condition: Condition,
    reading?: DisputeReading,
  ): Promise<DefenseOptions | undefined>;
  respond(
    keys: LiveAccount,
    charge: Charge,
    command: Decision,
    attempt: string,
  ): Promise<DisputeResult>;
}
