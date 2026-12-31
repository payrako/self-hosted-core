import type { Currency } from "../../../shared-kernel/money";
import type { view, State, Intent } from "../../payments/public-api";
export type SeriesQuery = { days: "7" | "14" | "30"; currency: Currency };
export type HistoryQuery = {
  before?: string;
  days?: "1" | "7" | "30" | "90";
  kind?: Intent["kind"];
  limit: number;
  state?: State;
  currency?: Currency;
  search?: string;
  provider?: string;
};
export type DeliveryStatus = "queued" | "delivered" | "dead";
type Series = {
  date: string;
  count: number;
  success: number;
  volume: string;
  atlas: number;
  boreal: number;
  byProvider?: Record<string, number>;
};
type Activity = {
  deliveries: {
    id: string;
    operation: string;
    type: string;
    status: DeliveryStatus;
    tries: number;
    created: string;
  }[];
  reviews: { operation: string; reason: string; created: string }[];
};
type HistoryItem = ReturnType<typeof view> & { provider: string | null };
export abstract class Reports {
  abstract healthy(): Promise<void>;
  abstract metrics(tenant: string): Promise<{
    total: string;
    uncertain: string;
    dead: string;
    backlog: string;
    reviews: string;
  }>;
  abstract summary(
    tenant: string,
    query: SeriesQuery,
  ): Promise<{ days: number; currency: Currency; series: Series[] }>;
  abstract list(
    tenant: string,
    query: HistoryQuery,
  ): Promise<{ items: HistoryItem[]; next: string | null }>;
  abstract activity(tenant: string, status?: DeliveryStatus): Promise<Activity>;
}
