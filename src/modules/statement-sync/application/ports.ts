import type { Material } from "../../credentials/public-api";
import type { FileInput, Incoming } from "../../settlements/public-api";
import type { Change, Source, Setup, Account, State } from "../domain/source";

export type Connection = {
  host: string;
  binding: string;
  origin: number;
  account: Account | null;
  keys: Material;
};
export type Job = { source: Source; id: string; now: number };
export type Page = {
  statement?: FileInput | Incoming;
  reversals?: string[];
  next: number;
  more?: boolean;
  waiting?: boolean;
};
export type ReadSource = (job: Job, keys: Material) => Promise<Page>;
export type Result = {
  added: number;
  ignored: number;
  conflict: boolean;
  id?: string;
};
export interface Catalog {
  list(page: number): Promise<unknown>;
  create(setup: Setup, connection: Connection): Promise<void>;
  get(id: string): Promise<Source>;
  change(
    source: Source,
    change: Exclude<Change, { action: "create" }>,
    state: State,
  ): Promise<void>;
}
export interface Options {
  configure(setup: Setup): Connection;
  manage<T>(tenant: string, fn: (catalog: Catalog) => Promise<T>): Promise<T>;
  claim(): Promise<Job | undefined>;
  keys(job: Job): Promise<Material>;
  read: ReadSource;
  commit(job: Job, page: Page): Promise<void>;
  fail(job: Job, reason: string, delay: number): Promise<void>;
}
