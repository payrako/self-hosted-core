import type {
  LiveAccount,
  LiveRefundGateway,
  RefundAnswer,
  RefundOrder,
} from "../../connectors/public-api";
import type { Machine } from "../../credentials/public-api";
import type { Refund, Intent, Target, Settings } from "../domain/live";
export type Query = {
  paymentId?: string;
  reference?: string;
  limit: number;
  after?: string;
};
export type SettingChange = Pick<
  Settings,
  "version" | "enabled" | "destinationVersion"
> & { subscribe: boolean };
export type Access =
  | { kind: "admin" }
  | { kind: "key"; grant: Machine }
  | { kind: "worker"; tenant: string };
export type Prepared = {
  keys: LiveAccount;
  version: number;
  session: string;
  attempt: string;
};
export interface Store {
  tenant: string;
  paused: boolean;
  available: boolean;
  machine: boolean;
  settings(): Promise<Settings>;
  save(change: SettingChange): Promise<void>;
  mfa(): Promise<boolean>;
  targets(search: string, after?: string): Promise<Target[]>;
  target(id: string): Promise<Target>;
  keys(t: Target): Promise<Prepared>;
  prior(key: string, intent: Intent): Promise<Refund | undefined>;
  add(
    key: string,
    input: Intent,
    t: Target,
    original: string,
    amount: number,
    credit?: { id: string; attempt: number },
  ): Promise<Refund>;
  linked(ids: string[]): Promise<Refund[]>;
  list(q: Query): Promise<Refund[]>;
  get(id: string): Promise<Refund>;
  result(id: string, answer: RefundAnswer, source: string): Promise<Refund>;
  claim(
    id: string,
    manual: boolean,
  ): Promise<
    | {
        account: LiveAccount;
        order: RefundOrder & { provider: string };
        external: string | null;
      }
    | undefined
  >;
}
export interface Ports {
  authenticate(key: string, scope: "refunds" | "read"): Promise<Machine>;
  gateway(provider: string): LiveRefundGateway | undefined;
  run<T>(scope: Access, fn: (tx: Store) => Promise<T>): Promise<T>;
  due(): Promise<{ tenant: string; id: string }[]>;
}
