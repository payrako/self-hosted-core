import type { Accounts } from "../../merchants/public-api";
import type { Audit } from "../../audit/public-api";
import type { Policies, SnapshotFor, Decision } from "../../routing/public-api";
import type {
  Operation,
  Intent,
  Submission,
  changed,
} from "../domain/operation";
import type { State } from "../domain/lifecycle";

export type Draft = Submission & {
  fingerprint: string;
  tenant: string;
  key: string;
  state: State;
  version: number;
  routing: Decision;
  distribution: number[] | null;
};
export interface OperationStore {
  initiatedByApprover(tenant: string, id: string): Promise<boolean>;
  lock(tenant: string, id: string): Promise<Operation>;
  findOrLock(
    tenant: string,
    kind: Intent["kind"],
    key: string,
  ): Promise<{ operation: Operation; fingerprint: string } | undefined>;
  insert(draft: Draft): Promise<Operation>;
  save(next: Operation, expectedRevision: number): Promise<void>;
  reserved(parent: Operation): Promise<number>;
  settled(parent: Operation): Promise<number>;
  shares(parent: Operation): Promise<(number[] | null)[]>;
  confirmedProvider(parent: Operation): Promise<string | undefined>;
}
export type Writer = {
  operations: OperationStore;
  notify(tenant: string, event: ReturnType<typeof changed>): Promise<void>;
};
export type Admission = Writer & {
  fingerprint(value: unknown): string;
  accounts: Accounts;
  policies: Policies;
  snapshot: SnapshotFor;
  blocked(tenant: string, id: string): Promise<boolean>;
};
export type Details = {
  nextAction?: import("../../../shared-kernel/direct").NextAction;
  events: {
    id: string;
    payload: ReturnType<typeof changed> & {
      id: string;
      environment: "sandbox";
    };
    status: string;
    tries: number;
    created_at: Date;
  }[];
  attempts: {
    id: string;
    provider: string;
    status: string;
    reference: string | null;
  }[];
  reviews: { reason: string; created_at: Date }[];
};
export type PaymentPorts = Admission & {
  audit: Audit;
  details(
    tenant: string,
    id: string,
    order: readonly string[],
  ): Promise<Details>;
};
