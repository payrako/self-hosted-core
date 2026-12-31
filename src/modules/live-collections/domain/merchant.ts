import type { Order } from "./collection";
import type { Pending } from "../../connectors/public-api";

export type PaymentView = {
  id: string;
  reference: string;
  paymentMethod: string;
  currency: Order["currency"];
  amount: number;
  status:
    | "checking"
    | "unavailable"
    | "pending"
    | "confirmed"
    | "declined"
    | "rejected"
    | "unknown"
    | "authorized";
  createdAt: Date;
  provider: string | null;
  nextAction?: Pending["nextAction"];
};
export function publicPayment(row: PaymentView) {
  // An Adyen completed pay-by-link proves authorisation, not capture.
  const status =
    row.provider === "adyen" && row.status === "confirmed"
      ? "authorized"
      : row.status;
  return {
    ...row,
    environment: "live" as const,
    status,
    createdAt: row.createdAt.toISOString(),
  };
}
export function canonicalOrder(order: Order) {
  return JSON.stringify([
    order.orderId,
    order.currency,
    order.amount,
    order.method,
    order.phone ?? null,
  ]);
}
