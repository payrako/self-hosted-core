import { assert, isRequestKey } from "../../../shared-kernel/rules";
import type { UnitOfWork } from "../../../shared-kernel/unit-of-work";
import type { Money } from "../../../shared-kernel/money";
import {
  submit,
  type Submission,
  type Admission,
} from "../../payments/public-api";
export type ScheduleConfig = Money & {
  first: string;
  timezone: string;
  periodDays: number;
  mandate: string;
};
type Due = {
  id: string;
  tenant: string;
  next_at: Date;
  config: ScheduleConfig;
};
type Status = "paused" | "active" | "revoked";
export interface ScheduleStore {
  create(
    tenant: string,
    key: string,
    config: ScheduleConfig,
    hash: string,
  ): Promise<{ id: string; status: Status; fingerprint: string }>;
  update(
    tenant: string,
    id: string,
    status: Status,
  ): Promise<{ id: string; status: Status } | undefined>;
  due(): Promise<Due | undefined>;
  advance(row: Due): Promise<void>;
}
type Ports = Admission & { schedules: ScheduleStore };
export class Subscriptions {
  constructor(
    private readonly run: UnitOfWork<Ports>,
    private readonly debit: (config: ScheduleConfig) => Submission,
  ) {}
  create(tenant: string, key: string, config: ScheduleConfig) {
    assert(isRequestKey(key), "invalid_key");
    assert(
      config.timezone === "UTC" ||
        Intl.supportedValuesOf("timeZone").includes(config.timezone),
      "invalid_timezone",
    );
    return this.run(async ({ schedules, fingerprint }) => {
      const hash = fingerprint(config);
      const row = await schedules.create(tenant, key, config, hash);
      assert(row.fingerprint === hash, "idempotency_conflict");
      return { id: row.id, status: row.status };
    });
  }
  update(tenant: string, id: string, status: Status) {
    return this.run(async ({ schedules }) => {
      const row = await schedules.update(tenant, id, status);
      assert(row, "schedule_unavailable");
      return row;
    });
  }
  tick() {
    return this.run(async (ports) => {
      const due = await ports.schedules.due();
      if (!due) return false;
      const key = "due:" + due.id + ":" + due.next_at.getTime();
      await submit(ports, due.tenant, key, this.debit(due.config));
      await ports.schedules.advance(due);
      return true;
    });
  }
}
