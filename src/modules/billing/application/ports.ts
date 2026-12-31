import type {
  Breakdown,
  TaxInput,
  TaxRule,
  CreditNote,
  CreditAmounts,
  NoteSummary,
} from "../domain/fiscal";
import type { Machine } from "../../credentials/public-api";
import type {
  Command,
  Customer,
  Invoice,
  InvoiceState,
  Plan,
  Price,
  Product,
  Profile,
  Quote,
  Sale,
  Schedule,
  Search,
} from "../domain/billing";
export type Settings = {
  enabled: boolean;
  version: number;
  profile: Profile | null;
  channelVersion: number | null;
};
export type Channel = {
  id: string;
  version: number;
  provider: string;
  medium: "sms" | "email";
  sender: string;
};
export type Account = {
  plan: Plan;
  basket?: Breakdown;
  adjustment: number;
  trialUntil: Date | null;
  pending: boolean;
  notify: boolean;
};
export type Info = {
  invoice: Invoice;
  seller: Profile;
  customer: Customer;
  note?: CreditNote;
};
export type Agreement = {
  id: string;
  planId: string;
  reference: string;
  provider: string;
  revision: number;
  paid: number;
  status: string;
  trialUntil: string | null;
  nextDue: string | null;
  adjustment: number;
  pending: boolean;
  basketTotal?: number;
};
export type Access =
  | { kind: "key"; grant: Machine }
  | { kind: "admin" }
  | { kind: "system"; tenant: string };
export type Reminder = {
  id: string;
  days: number;
  dueAt: string;
  state: string;
  failure: string | null;
};
export type Calendar = (
  anchor: Date,
  cadence: "week" | "month" | "year",
  after: Date,
) => Date;
export interface Store {
  refunds: import("../../refunds/public-api").CreditRefunds;
  now: Date;
  available: boolean;
  paused: boolean;
  rules(country?: string): Promise<TaxRule[]>;
  linePlans(ids: string[]): Promise<Plan[]>;
  rule(id: string): Promise<TaxRule>;
  publish(input: TaxInput): Promise<string>;
  notes(id: string): Promise<CreditNote[]>;
  summaries(ids: string[]): Promise<Map<string, NoteSummary[]>>;
  note(id: string, invoiceId: string): Promise<CreditNote>;
  credit(input: CreditAmounts): Promise<{ id: string; number: string }>;
  settings(): Promise<Settings>;
  channels(): Promise<Channel[]>;
  configure(
    enabled: boolean,
    version: number,
    profile: Profile,
    channelVersion: number | null,
  ): Promise<void>;
  audit(action: string, subject: string): Promise<void>;
  replay(key: string, c: Command): Promise<string | undefined>;
  remember(key: string, c: Command, id: string): Promise<void>;
  products(): Promise<Product[]>;
  plans(): Promise<Plan[]>;
  contracts(after?: string, reference?: string): Promise<Agreement[]>;
  product(id: string): Promise<Product>;
  plan(id: string): Promise<Plan>;
  addProduct(input: { code: string; name: string }): Promise<string>;
  addPlan(input: Price): Promise<string>;
  archive(input: { id: string; kind: "product" | "plan" }): Promise<void>;
  attach(s: Schedule, input: Sale, basket?: Breakdown): Promise<void>;
  account(id: string): Promise<Account | undefined>;
  stopReminders(id: string): Promise<void>;
  current(s: Schedule, mode: Quote["mode"]): Promise<Date>;
  proposal(s: Schedule): Promise<Quote | null>;
  quote(id: string): Promise<Quote>;
  saveQuote(q: Quote): Promise<void>;
  accept(q: Quote): Promise<void>;
  trial(s: Schedule): Promise<void>;
  issued(id: string, cycle: number): Promise<Invoice | undefined>;
  issue(
    s: Schedule,
    a: Account,
    settings: Settings,
    due: Date,
    end: Date | null,
  ): Promise<Invoice>;
  update(
    id: string,
    cycle: number,
    status: InvoiceState,
    paymentId?: string | null,
  ): Promise<void>;
  invoices(q: Search, subscriptionId?: string): Promise<Invoice[]>;
  invoice(id: string, subscriptionId?: string): Promise<Invoice>;
  document(invoice: Invoice): Promise<Info>;
  reminders(id: string): Promise<Reminder[]>;
}
export interface Unit {
  db: Store;
  mfa(): Promise<boolean>;
  providers(): Promise<string[]>;
  lookup(id: string): Promise<Schedule>;
  enroll(input: Sale, p: Plan, key: string): Promise<Schedule>;
  checkLimit(amount: number, hosted: boolean): void;
  validate(s: Schedule, amount: number): Promise<void>;
  repriceDue(s: Schedule, close: boolean): Promise<void>;
  issue(s: Schedule): Promise<void>;
}
export interface Ports {
  run<T>(scope: Access, fn: (tx: Unit) => Promise<T>): Promise<T>;
  authenticate(key: string, scope: "billing"): Promise<Machine>;
  link(id: string): string;
  resolve(
    token: string,
    write: boolean,
  ): Promise<{ tenant: string; id: string }>;
  render(data: Info): Promise<string>;
  uuid(): string;
  poll(): Promise<void>;
}
