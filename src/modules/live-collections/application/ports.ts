import type {
  AccessKeys,
  LiveAccount,
  Outlet,
  LiveConnector,
} from "../../connectors/public-api";
import type { LiveDecision, RouteOrder } from "../../routing/public-api";
import type { SyncRecords } from "./sync-ports";
import type { Scope, Collection, Order } from "../domain/collection";

export type Binding = {
  version: number;
  store: Outlet;
  webhook: boolean;
  changedAt: Date;
  checkedAt: Date | null;
  usedAt: Date | null;
  revoked: boolean;
};
export type Action =
  | "destination"
  | "disconnect"
  | "review"
  | "replay"
  | "test"
  | "publish"
  | "route"
  | "configure"
  | "verify"
  | "remove"
  | "discover"
  | "collect"
  | "check"
  | "confirmed"
  | "declined"
  | "rejected"
  | "pending"
  | "unknown";
export interface Records extends SyncRecords {
  binding(): Promise<Binding | undefined>;
  resolve(binding: Binding): Promise<LiveAccount>;
  replace(store: Outlet, version: number, account: LiveAccount): Promise<void>;
  checked(): Promise<void>;
  remove(): Promise<void>;

  outstanding(): Promise<boolean>;
  history(): Promise<Collection[]>;
  byId(id: string): Promise<Collection | undefined>;
  add(c: Collection): Promise<void>;
  update(c: Collection): Promise<void>;
  audit(action: Action, id?: string): Promise<void>;
}
export type MerchantSession = {
  now: Date;
  paused: boolean;
  records(provider: string): Records;
};
export type Session = {
  disputeEvidence?: (
    store: string,
    notice: import("../../connectors/public-api").DisputeNotice,
  ) => Promise<void>;
  refundEvidence?: (
    store: string,
    notice: import("../../connectors/public-api").RefundProof,
  ) => Promise<void>;
  db: Records;
  now: Date;
  paused: boolean;
};
export type Run = <T>(
  scope: Scope,
  personal: boolean,
  fn: (session: Session) => Promise<T>,
) => Promise<T>;
export type Ticket = { scope: Scope; owner: string; version: number } & (
  | { kind: "setup"; stores: Outlet[]; keys: AccessKeys }
  | {
      kind: "routing";
      order: RouteOrder;
      decision: LiveDecision;
    }
  | { kind: "payment"; order: Order; store: Outlet }
);
export interface Drafts {
  issue(value: Ticket): string;
  get(id: string, scope: Scope, owner: string): Ticket;
  forget(id: string): void;
}
export type Options = {
  gateway: LiveConnector;
  max: number;
  run: Run;
  drafts: Drafts;
  uuid: () => string;
};
