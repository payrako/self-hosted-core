import type { ReturnRead } from "./returns";
import type { Reconciliation } from "../domain/returns";
import type {
  Account,
  Batch,
  Credit,
  Currency,
  Incoming,
  LoadedLine,
  Pair,
  Payment,
  Rate,
} from "../domain/model";

export type FileInput = { csv: string } & (
  { source: "bank" } | ({ source: "stripe" | "adyen" | "standard" } & Account)
);
export type Section =
  "payouts" | "refunds" | "bank" | "payments" | "rates" | "imports" | "audit";
export type Query = {
  section: Section;
  month: string;
  currency: Currency;
  page: number;
  provider?: string;
  search?: string;
};
export const size = 20;
export type Entry = Credit & {
  id: string;
  payout: string | null;
  ambiguous: boolean;
  changed?: boolean;
};
export type Unpaid = Payment & Account & { created: string };
export type Receipt = {
  id: string;
  source: string;
  provider: string | null;
  count: number;
  created: string;
  retired: string | null;
};
export type Event = {
  id: string;
  actor: string;
  action: string;
  target: string;
  related: string | null;
  reason: string | null;
  created: string;
};
export type Totals = {
  gross: number;
  fees: number;
  adjustments: number;
  net: number;
  declared: number;
  received: number;
  count: number;
  paired: number;
};
export type Prepared = Omit<Batch, "items"> & { items: LoadedLine[] };
export type Import =
  | Extract<Incoming, { source: "bank" }>
  | (Account & {
      source: "stripe" | "adyen" | "standard";
      batches: Prepared[];
    });
export type Summary = {
  totals: Totals;
  refunds?: Reconciliation[];
  payouts: Pair[];
  credits: Entry[];
  payments: Unpaid[];
  rates: (Rate & { id: string })[];
  imports: Receipt[];
  audit: Event[];
};
export interface Store {
  returns: ReturnRead;
  accounts(): Promise<Account[]>;
  latestRetired(digest: string): Promise<string | undefined>;
  find(digest: string): Promise<string | undefined>;
  resolve(data: Incoming): Promise<Import>;
  save(data: Import, digest: string): Promise<string>;
  summary(filter: Query): Promise<Summary>;
  payout(id: string): Promise<Pair | undefined>;
  lines(ids: string[]): Promise<Map<string, LoadedLine[]>>;
  credit(id: string): Promise<Entry | undefined>;
  candidates(payout: Pair, entry?: string): Promise<Entry[]>;
  rule(rate: Rate): Promise<string>;
  retire(kind: "import" | "rate", id: string): Promise<boolean>;
  link(id: string, credit: string | null): Promise<void>;
  audit(
    action: string,
    target: string,
    reason?: string,
    related?: string,
  ): Promise<void>;
}
export type Session = { paused: boolean; store: Store };
export type Options = {
  read<T>(tenant: string, fn: (session: Session) => Promise<T>): Promise<T>;
  run<T>(tenant: string, fn: (session: Session) => Promise<T>): Promise<T>;
  parse(file: FileInput): Incoming;
  fingerprint(tenant: string, input: Incoming): string;
};
