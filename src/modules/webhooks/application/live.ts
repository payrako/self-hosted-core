import { assert } from "../../../shared-kernel/rules";
export const destinationContext = (tenant: string, version: number) => ({
  tenant,
  provider: "merchant:webhook",
  version,
});
export type LiveMessage = {
  id: string;
  tenant: string;
  type: string;
  timestamp: string;
  environment: "live";
  data:
    | null
    | {
        id: string;
        paymentId: string;
        provider: string;
        revision: number;
        amount: number;
        currency: string;
        status: string;
        funds: string;
        response: string;
        dueAt: string | null;
      }
    | {
        id: string;
        paymentId: string;
        reference: string;
        provider: string;
        revision: number;
        amount: number;
        currency: string;
        status: string;
      }
    | {
        id: string;
        version: number;
        kind: string;
        state: string;
        severity: string;
        issues: string[];
      }
    | {
        id: string;
        provider: string;
        orderId: string;
        revision: number;
        amount: number;
        currency: string;
        method: string;
        status: string;
      };
};
export type Job = {
  tenant: string;
  id: string;
  tries: number;
  replays: number;
  version: number;
  message: LiveMessage;
  url: string;
  secret: string;
};
export type Result = {
  code: number | null;
  reason: "network" | "blocked" | "http" | "ack" | "unavailable" | null;
};
export type LiveReceiver = (job: Job) => Promise<Result>;
export interface LiveQueue {
  claim(only?: { tenant: string; id: string }): Promise<Job | undefined>;
  finish(
    job: Job,
    result: Result,
    state: "queued" | "dead" | "delivered",
    delay: number,
  ): Promise<boolean>;
}
export class LiveNotifications {
  constructor(
    private readonly queue: LiveQueue,
    private readonly send: LiveReceiver,
    private readonly jitter: () => number = Math.random,
  ) {}
  async deliver(only?: { tenant: string; id: string }) {
    const job = await this.queue.claim(only);
    if (!job) return;
    const result = await this.send(job).catch(() => ({
      code: null,
      reason: "network" as const,
    }));
    const success =
      result.reason === null &&
      result.code !== null &&
      result.code >= 200 &&
      result.code < 300;
    const terminal =
      job.tries >= 6 ||
      job.message.type === "webhook.test" ||
      result.reason === "blocked";
    const state = success ? "delivered" : terminal ? "dead" : "queued";
    const delay =
      Math.min(3600, 15 * 4 ** (job.tries - 1)) + Math.floor(5 * this.jitter());
    return {
      saved: await this.queue.finish(job, result, state, delay),
      success,
    };
  }
  async test(tenant: string, id: string) {
    const result = await this.deliver({ tenant, id });
    assert(result?.saved, "stale_version");
    assert(result.success, "webhook_test_failed");
  }
}
