import { assert } from "./rules";
export const currencies = [
  "EUR",
  "USD",
  "JPY",
  "KWD",
  "XOF",
  "GBP",
  "CAD",
] as const;
export type Currency = (typeof currencies)[number];
export const maxAmount = 999_999_999_999;
export type Money = Readonly<{ amount: number; currency: Currency }>;
export function money(amount: number, currency: Currency): Money {
  assert(
    Number.isSafeInteger(amount) &&
      amount > 0 &&
      amount <= maxAmount &&
      currencies.includes(currency),
    "invalid_request",
  );
  return { amount, currency };
}
export function allocate(amount: number, parts: number) {
  assert(
    Number.isSafeInteger(amount) &&
      Number.isSafeInteger(parts) &&
      parts > 0 &&
      amount >= parts &&
      parts <= 20,
    "invalid_split",
  );
  return Array.from(
    { length: parts },
    (_, i) => Math.floor(amount / parts) + (i < amount % parts ? 1 : 0),
  );
}
