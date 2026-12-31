import type { Collection } from "../domain/collection";
import type { Verdict } from "../domain/evidence";
export type Signal = {
  eventId: string;
  reference: string;
  amount: number;
  currency: string;
  requestId?: string;
  attempt?: string;
  method?: string;
};
export interface SyncRecords {
  receipt(
    signal: Signal,
    item: Collection | undefined,
    result: Verdict,
  ): Promise<"new" | "duplicate" | "conflict">;
  schedule(item: Collection, event: Signal): Promise<void>;
  claim(item: Collection, manual: boolean): Promise<string | undefined>;
  finishCheck(id: string, token: string, next: Collection): Promise<boolean>;
  enqueue(item: Collection): Promise<void>;
}
