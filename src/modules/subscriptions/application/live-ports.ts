import type { ApiLimits, Machine } from "../../credentials/public-api";
import type { Mandate } from "../../connectors/public-api";
import type {
  LiveCollections,
  Records,
  Collection,
  Order,
} from "../../live-collections/public-api";
import type { Agreement, Terms, Change, Status } from "../domain/live";
export type Access =
  | { kind: "admin" }
  | { kind: "key"; grant: Machine }
  | { kind: "system"; tenant: string };
export type Settings = {
  enabled: boolean;
  subscribed: boolean;
  version: number;
  destinationVersion: number | null;
};
export type Preferences = Omit<Settings, "subscribed"> & { subscribe: boolean };
export type Search = {
  after?: string;
  reference?: string;
  status?: Status;
  limit: number;
};
export type Occurrence = "enrollment" | "approval" | "renewal";
export interface Session {
  billing: import("../../billing/public-api").Cycle;
  tenant: string;
  now: Date;
  paused: boolean;
  available: boolean;
  limits: ApiLimits;
  settings(): Promise<Settings>;
  saveSettings(input: Preferences): Promise<void>;
  mfa(): Promise<boolean>;
  name(): Promise<string>;
  auditLink(s: Agreement): Promise<void>;
  records(provider: string, s?: Agreement): Records;
  existing(input: Terms, key: string): Promise<Agreement | undefined>;
  create(
    input: Terms,
    key: string,
    store: string,
    billed?: boolean,
  ): Promise<Agreement>;
  lookup(id: string): Promise<Agreement>;
  list(q: Search): Promise<Agreement[]>;
  history(
    id: string,
  ): Promise<
    { revision: number; status: string; source: string; at: string }[]
  >;
  payments(id: string): Promise<
    {
      id: string;
      dueAt: string;
      approvedAt: string | null;
      kind: Occurrence;
      status: Collection["status"];
    }[]
  >;
  save(
    s: Agreement,
    source: string,
    wake: Date | null,
    mandate?: Mandate | null,
  ): Promise<Agreement>;
  wake(s: Agreement, at: Date): Promise<void>;
  seen(id: string, key: string, c: Change): Promise<boolean>;
  issuer(s: Agreement): Promise<boolean>;
  claim(s: Agreement, order: Order): Promise<string>;
  occurrence(s: Agreement, id: string, kind: Occurrence): Promise<void>;
  mandate(s: Agreement): Promise<Mandate | undefined>;
}
export interface Ports {
  run<T>(access: Access, fn: (s: Session) => Promise<T>): Promise<T>;
  authenticate(key: string, scope: "subscriptions"): Promise<Machine>;
  link(id: string): string;
  resolve(
    token: string,
    write: boolean,
  ): Promise<{ tenant: string; id: string }>;
  engine(provider: string): LiveCollections | undefined;
  due(): Promise<{ tenant: string; id: string }[]>;
}
