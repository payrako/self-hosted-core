import type { RefundSummary } from "../../refunds/public-api";
export type Money = "EUR" | "USD" | "XOF";
export type TaxInput = {
  country: string;
  category: string;
  version: number;
  label: string;
  taxBps: number;
  treatment: "taxable" | "exempt" | "reverse_charge";
  basis?: string;
  enabled: boolean;
};
export type TaxRule = TaxInput & { id: string };
export type Item = {
  planId: string;
  quantity: number;
  category: string;
  version: number;
  pricing: "inclusive" | "exclusive";
};
export type BasketInput = { country: string; lines: Item[] };
export type Amounts = { net: number; tax: number; total: number };
export type Line = Amounts & {
  line: number;
  description: string;
  quantity: number;
  unitAmount: number;
  pricing: Item["pricing"];
  taxBps: number;
  planId?: string;
  rule?: TaxRule;
};
export type Breakdown = Amounts & {
  country: string;
  currency: Money;
  lines: Line[];
};
export type CreditInput = {
  invoiceId: string;
  reason: string;
  expectedCredited: number;
  kind: "before_payment" | "after_payment";
  closeAgreement?: true;
  refund?: true;
  lines: { line: number; amount: number }[];
};
export type RefundCreditInput = {
  invoiceId: string;
  noteId: string;
  expectedAmount: number;
  currency: Money;
  retryOf?: string;
};
export type CreditLine = Amounts & { line: number };
export type NoteSummary = {
  refundStatus?: RefundSummary["status"];
  id: string;
  number: string;
  issuedAt: string;
  total: number;
};
export type CreditAmounts = Amounts & {
  invoiceId: string;
  invoiceNumber: string;
  currency: Money;
  reason: string;
  kind: CreditInput["kind"];
  lines: CreditLine[];
};
export type CreditNote = NoteSummary &
  CreditAmounts & { refunds?: RefundSummary[] };
