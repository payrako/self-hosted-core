// A read model over confirmed collections only. Never treat an authorization as revenue.
export type ProductionDay = {
  date: string;
  provider: string;
  currency: string;
  confirmed: number;
  pending: number;
  unknown: number;
  failed: number;
  gross: string;
};
export type OperationFilter = {
  limit: number;
  before?: string;
  id?: string;
  days?: string;
  search?: string;
  currency?: string;
  provider?: string;
  state?: string;
  kind?: string;
};
export type ReportOperation = {
  id: string;
  kind: string;
  state: string;
  amount: number;
  currency: string;
  provider: string;
  method: string;
  orderId: string;
  parent: string | null;
  createdAt: Date;
  updatedAt: Date;
};
export abstract class ProductionReporting {
  abstract operations(
    tenant: string,
    filter: OperationFilter,
  ): Promise<{ items: ReportOperation[]; next: string | null }>;
  abstract overview(tenant: string): Promise<{
    environment: "production";
    today: string;
    connected: string[];
    days: ProductionDay[];
  }>;
}
