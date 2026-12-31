import type { Machine } from "../../credentials/public-api";
import type {
  LiveAccount,
  DisputeGateway,
  Decision,
  DisputeResult,
  Projection,
  Charge,
  DisputeReading,
} from "../../connectors/public-api";
import type { Docket } from "../domain/live";
export type Access =
  | { kind: "admin" }
  | { kind: "key"; grant: Machine }
  | { kind: "worker"; tenant: string };
export type Settings = {
  enabled: boolean;
  version: number;
  destinationVersion: number | null;
  subscribed: boolean;
};
export type Preferences = Omit<Settings, "subscribed"> & { subscribe: boolean };
export type Filter = {
  after?: string;
  paymentId?: string;
  query?: string;
  status?: string;
  provider?: string;
  limit: number;
};
export type Reply = Decision & { revision: number; consent: true };
export type Identity = {
  tenant: string;
  provider: string;
  store: string;
  external: string;
};
export type History = {
  revision: number;
  source: string;
  status: string;
  response: string;
  decision: string | null;
  funds: string;
  at: string;
};
export type Claim = Identity & Charge & { lease: string; keys?: LiveAccount };
export type Attempt = { id: string; tenant: string };
export interface Store {
  available: boolean;
  paused: boolean;
  now: Date;
  settings(): Promise<Settings>;
  configure(change: Preferences): Promise<void>;
  mfa(): Promise<boolean>;
  overview(): Promise<{
    open: number;
    urgent: number;
    checking: number;
    unmatched: number;
  }>;
  list(filter: Filter): Promise<Docket[]>;
  get(id: string): Promise<Docket>;
  history(id: string): Promise<History[]>;
  account(row: Docket): Promise<{ keys: LiveAccount; version: number }>;
  verify(
    reading: DisputeReading,
    provider: string,
    store: string,
  ): Promise<boolean>;
  prior(id: string, key: string, cmd: Reply): Promise<boolean>;
  reserve(r: Docket, key: string, cmd: Reply): Promise<Attempt>;
  finish(id: string, attempt: string, result: DisputeResult): Promise<void>;
  claim(key: Identity, read: boolean): Promise<Claim | undefined>;
  signals(claim: Claim): Promise<string[]>;
  observe(
    claim: Claim,
    view: Projection,
    reading?: DisputeReading,
  ): Promise<void>;
}
export interface Ports {
  authenticate(key: string, scope: "disputes"): Promise<Machine>;
  gateway(provider: string): DisputeGateway | undefined;
  run<T>(access: Access, fn: (store: Store) => Promise<T>): Promise<T>;
  due(): Promise<Identity[]>;
}
