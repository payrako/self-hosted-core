import type { UnitOfWork } from "../../../shared-kernel/unit-of-work";
import { assert } from "../../../shared-kernel/rules";
import type { Audit } from "../../audit/public-api";
export type Delivery = {
  tenant: string;
  id: string;
  tries: number;
  payload: unknown;
};
export interface Outbox {
  lease(): Promise<Delivery | undefined>;
  finish(
    event: Delivery,
    status: "delivered" | "dead" | "queued",
    delay: number,
  ): Promise<void>;
  replay(tenant: string, id: string): Promise<boolean>;
}
export type Receiver = (event: Delivery) => Promise<boolean>;
type Ports = { outbox: Outbox; audit: Audit };
export class Notifications {
  constructor(
    private readonly run: UnitOfWork<Ports>,
    private readonly receiver?: Receiver,
    private readonly jitter: () => number = Math.random,
  ) {}
  replay(tenant: string, id: string) {
    return this.run(async ({ outbox, audit }) => {
      assert(await outbox.replay(tenant, id), "not_replayable");
      await audit(tenant, "merchant", "replay", id);
      return { accepted: true };
    });
  }
  async deliver() {
    if (!this.receiver) return false;
    const event = await this.run(({ outbox }) => outbox.lease());
    if (!event) return false;
    const ok = await this.receiver(event);
    const status = ok ? "delivered" : event.tries >= 6 ? "dead" : "queued";
    await this.run(({ outbox }) =>
      outbox.finish(event, status, 2 ** event.tries + this.jitter()),
    );
    return true;
  }
}
