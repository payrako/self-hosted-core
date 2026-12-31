export const kinds = [
  "payment",
  "refund",
  "transfer",
  "capture",
  "cancel",
  "payout",
  "recurring",
  "split",
] as const;
export type OperationKind = (typeof kinds)[number];
