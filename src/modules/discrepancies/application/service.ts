import { assert } from "../../../shared-kernel/rules";
import {
  kinds,
  decide,
  observe,
  type Ticket,
  type Transition,
  type Observation,
  type Kind,
  type Command,
  type Policy,
} from "../domain/case";

export type Cursors = Partial<Record<Kind, string>>;
export type Filter = {
  filter:
    | "active"
    | "critical"
    | "mine"
    | "unread"
    | "deferred"
    | "accepted"
    | "resolved"
    | "failed"
    | "all";
  kind?: Kind;
  page: number;
  search?: string;
};
export type Operation =
  | ({ action: "history" } & Filter)
  | { action: "summary" }
  | { action: "scan" }
  | { action: "detail"; id: string; page: number }
  | { action: "seen" | "retry"; id: string; version: number }
  | ({ action: "configure" } & Policy)
  | Command;
export interface Book {
  policy: Policy;
  now: Date;
  paused: boolean;
  actor: string | null;
  cursors: Cursors;
  next(kind: Kind, after?: string): Promise<{ ids: string[]; more: boolean }>;
  sample(kind: Kind, ids: string[]): Promise<Observation[]>;
  current(kind: Kind, ids: string[]): Promise<Ticket[]>;
  save(change: Transition, note?: string): Promise<void>;
  checkpoint(cursors: Cursors): Promise<void>;
  find(id: string): Promise<Ticket | undefined>;
  configure(settings: Policy): Promise<void>;
  retry(id: string, version: number): Promise<void>;
  seen(id: string, version: number): Promise<void>;
  summary(): Promise<unknown>;
  history(filter: Filter): Promise<unknown>;
  detail(id: string, page: number): Promise<unknown>;
}
type Options = {
  uuid: () => string;
  run<T>(
    tenant: string,
    write: boolean,
    fn: (book: Book) => Promise<T>,
  ): Promise<T>;
  claim(fn: (book: Book) => Promise<void>): Promise<boolean>;
};
const ok = { kind: "ok" } as const;

export class Discrepancies {
  constructor(private options: Options) {}
  async scan(book: Book) {
    const cursors: Cursors = {};
    for (const kind of kinds) {
      const { ids, more } = await book.next(kind, book.cursors[kind]);
      if (!ids.length) continue;
      if (more) cursors[kind] = ids[ids.length - 1];
      const observations = new Map(
        (await book.sample(kind, ids)).map((o) => [o.subject, o]),
      );
      const previous = new Map(
        (await book.current(kind, ids)).map((c) => [c.subject, c]),
      );
      for (const id of ids) {
        const change = observe(
          previous.get(id),
          observations.get(id),
          book.now,
          book.policy,
          this.options.uuid,
        );
        if (change) await book.save(change);
      }
    }
    await book.checkpoint(cursors);
  }
  poll() {
    return this.options.claim((book) => this.scan(book));
  }
  execute(tenant: string, op: Operation) {
    const writing = !["summary", "history", "detail"].includes(op.action);
    return this.options.run(tenant, writing, async (book) => {
      const actor = book.actor;
      assert(actor, "forbidden");
      switch (op.action) {
        case "summary":
          return book.summary();
        case "history":
          return book.history(op);
        case "detail":
          return book.detail(op.id, op.page);
      }
      assert(!book.paused, "tenant_suspended");
      switch (op.action) {
        case "scan":
          await this.scan(book);
          break;
        case "seen":
          await book.seen(op.id, op.version);
          break;
        case "retry":
          await book.retry(op.id, op.version);
          break;
        case "configure":
          assert(op.version === book.policy.version, "stale_version");
          assert(
            (op.alerts === "off") === (op.destinationVersion === null),
            "invalid_request",
          );
          await book.configure(op);
          break;
        default: {
          const ticket = await book.find(op.id);
          assert(ticket, "not_found");
          const [fresh] = await book.sample(ticket.kind, [ticket.subject]);
          assert(fresh?.fingerprint === ticket.fingerprint, "stale_version");
          await book.save(
            decide(ticket, op, actor, book.now, book.policy),
            op.note,
          );
        }
      }
      return ok;
    });
  }
}
