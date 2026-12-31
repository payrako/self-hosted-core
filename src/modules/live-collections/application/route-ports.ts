import type {
  LiveDecision,
  LivePolicy,
  Probe,
  RouteOrder,
  Sample,
} from "../../routing/public-api";
import type { MerchantSession } from "./ports";

export type Revision = { version: number; policy: LivePolicy; createdAt: Date };
export type RunState = "checking" | "dispatched" | "unavailable" | "stopped";
type Review = {
  id: string;
  version: number;
  decision: LiveDecision;
  order: RouteOrder;
};
export interface RouteStore {
  revisions(limit: number): Promise<Revision[]>;
  publish(version: number, policy: LivePolicy): Promise<void>;
  samples(provider: string, version: number): Promise<Sample[]>;
  recent(): Promise<
    Array<
      Review & {
        state: RunState;
        provider: string | null;
        status: string | null;
        createdAt: Date;
        probes: Probe[];
      }
    >
  >;
  available(orderId: string): Promise<void>;
  exists(id: string): Promise<boolean>;
  start(review: Review): Promise<void>;
  checking(id: string): Promise<void>;
  record(id: string, probe: Probe): Promise<void>;
  close(
    id: string,
    state: Exclude<RunState, "checking">,
    provider?: string,
  ): Promise<void>;
}
export type RouteSession = MerchantSession & { routes: RouteStore };
export type RunRouting = <T>(
  tenant: string,
  fn: (session: RouteSession) => Promise<T>,
) => Promise<T>;
