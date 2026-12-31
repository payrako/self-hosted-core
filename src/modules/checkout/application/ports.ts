import type { Machine } from "../../credentials/public-api";
import type {
  MerchantPayments,
  PaymentSession,
  PaymentView,
} from "../../live-collections/public-api";
import type { Profile, Purchase, Session } from "../domain/session";
export type Query = { after?: string; reference?: string; limit: number };
export type Store = {
  now: Date;
  paused: boolean;
  available: boolean;
  returnUrl: string | null;
  profile(version?: number): Promise<{ version: number; profile: Profile }>;
  save(version: number, profile: Profile): Promise<void>;
  factor(): Promise<boolean>;
  prior(key: string): Promise<Session | undefined>;
  add(
    key: string,
    order: Purchase,
    revision: number,
    minutes: number,
  ): Promise<Session>;
  find(id: string): Promise<Session>;
  page(q: Query): Promise<Session[]>;
  cancel(id: string): Promise<void>;
  attach(id: string, payment: string): Promise<void>;
  payments(ids: string[]): Promise<PaymentView[]>;
};
export type Ports = {
  engine: MerchantPayments;
  admin<T>(fn: (s: Store) => Promise<T>): Promise<T>;
  authenticate(key: string, scope: "read" | "payments"): Promise<Machine>;
  run<T>(
    grant: Machine,
    fn: (s: Store, tx: PaymentSession) => Promise<T>,
  ): Promise<T>;
  link(id: string): string;
  resolve(
    token: string,
    write: boolean,
  ): Promise<{ id: string; grant: Machine }>;
};
