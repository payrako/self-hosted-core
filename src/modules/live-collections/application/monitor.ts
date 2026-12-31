import { assert } from "../../../shared-kernel/rules";
import { reviewState, type Observation } from "../../reconciliation/public-api";
import type { LiveNotifications } from "../../webhooks/public-api";
import type { MerchantSession } from "./ports";
import type { Verdict, Discrepancy } from "../domain/evidence";

export type Section = "payments" | "receipts" | "checks" | "deliveries";
export type Filter = {
  section: Section;
  page: number;
  open: boolean;
  queued?: boolean;
  orderId?: string;
  provider?: string;
};
type Entry = { id: string; createdAt: Date; orderId: string; provider: string };
type Results = {
  payments: Array<
    Entry &
      Observation & {
        checkAfter: Date | null;
        amount: number;
        currency: string;
        failures: number;
      }
  >;
  receipts: Array<
    Omit<Entry, "orderId"> & {
      orderId: string | null;
      outcome: Verdict["outcome"];
      discrepancy: Discrepancy | null;
      expectedAmount: number | null;
      expectedCurrency: string | null;
      reportedAmount: number;
      reportedCurrency: string | null;
      duplicates: number;
      lastSeen: Date;
      reviewedAt: Date | null;
    }
  >;
  checks: Array<
    Entry & { outcome: string; reason: string | null; source: string }
  >;
  deliveries: Array<
    Omit<Entry, "provider" | "orderId"> & {
      provider: string | null;
      orderId: string | null;
      event: string;
      state: string;
      tries: number;
      replays: number;
      version: number;
      responseCode: number | null;
      dueAt: Date | null;
      reason: string | null;
    }
  >;
};
export const pageSize = 25;
type Destination = {
  version: number;
  host: string | null;
  verifiedAt: Date | null;
};
export interface MonitorStore {
  destination(): Promise<Destination>;
  replace(
    version: number,
    value?: { url: string; secret: string },
  ): Promise<void>;
  test(version: number): Promise<string>;
  replay(version: number, id: string): Promise<boolean>;
  review(id: string): Promise<boolean>;
  summary(): Promise<{
    pending: number;
    issues: number;
    dead: number;
    queued: number;
  }>;
  history(filter: Filter): Promise<Results>;
}
type Session = MerchantSession & { store: MonitorStore };
type Options = {
  run<T>(tenant: string, fn: (tx: Session) => Promise<T>): Promise<T>;
  providers: string[];
  notifications: Pick<LiveNotifications, "test">;
  secret(): string;
};
type Change =
  | { action: "test" | "disconnect"; version: number }
  | { action: "destination"; version: number; url: string }
  | { action: "replay"; version: number; id: string }
  | { action: "review"; id: string };
export class LiveMonitor {
  constructor(private readonly options: Options) {}
  snapshot(
    tenant: string,
    filter: Filter = { section: "payments", page: 0, open: false },
  ) {
    return this.options.run(tenant, async ({ store, now, paused, records }) => {
      const bindings = [];
      for (const provider of this.options.providers) {
        const record = await records(provider).binding();
        bindings.push({
          provider,
          connected: !!record && !record.revoked,
          webhook: !!record?.webhook && !record.revoked,
          path: "/hooks/live/" + tenant + "/" + provider,
        });
      }
      const rows = await store.history(filter);
      const more = rows[filter.section].length > pageSize;
      if (more) rows[filter.section].pop();
      return {
        ...rows,
        payments: rows.payments.map((payment) => ({
          ...payment,
          state: reviewState(payment, now),
        })),
        more,
        paused,
        bindings,
        summary: await store.summary(),
        destination: await store.destination(),
      };
    });
  }
  async change(tenant: string, change: Change) {
    const result = await this.options.run(
      tenant,
      async ({ store, paused, records }) => {
        const audit = records("webhooks").audit;
        if (change.action === "review") {
          assert(await store.review(change.id), "stale_version");
          await audit("review", change.id);
          return;
        }
        const current = await store.destination();
        assert(current.version === change.version, "stale_version");
        if (change.action === "disconnect") {
          assert(current.host, "stale_version");
          await store.replace(current.version + 1);
          await audit("disconnect");
          return;
        }
        assert(!paused, "tenant_suspended");
        if (change.action === "destination") {
          const secret = this.options.secret();
          await store.replace(current.version + 1, { url: change.url, secret });
          await audit("destination");
          return { secret };
        }
        assert(current.host, "stale_version");
        if (change.action === "replay") {
          assert(
            current.verifiedAt &&
              (await store.replay(current.version, change.id)),
            "not_replayable",
          );
          await audit("replay", change.id);
          return;
        }
        const id = await store.test(current.version);
        await audit("test", id);
        return { id };
      },
    );
    if (result?.id) await this.options.notifications.test(tenant, result.id);
    return result?.secret ? { secret: result.secret } : { ok: true };
  }
}
