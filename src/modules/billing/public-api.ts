export type { Cycle, Schedule, Quote, PayerInfo } from "./domain/billing";
export function customerContext(tenant: string, id: string) {
  return { tenant, provider: "invoice:" + id, version: 1 };
}
