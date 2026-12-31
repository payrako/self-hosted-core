import { assert } from "../../../shared-kernel/rules";
import type { Order } from "../../live-collections/public-api";
export type Method = "wave" | "orange" | "djamo" | "mtn" | "moov" | "hosted";
export type Profile = {
  name: string;
  accent: string;
  theme: "light" | "dark";
  locale: "fr" | "en";
  logo: string | null;
  methods: Method[];
  enabled: boolean;
  minutes: number;
};
export type Purchase = {
  reference: string;
  currency: Order["currency"];
  amount: number;
};
export type Session = Purchase & {
  id: string;
  keyId: string;
  version: number;
  createdAt: Date;
  expiresAt: Date;
  cancelledAt: Date | null;
  paymentId: string | null;
};
export type Selection = {
  paymentMethod: Method;
  phone?: string;
  consent: true;
};
export function state(s: Session, now: Date) {
  if (s.paymentId) return "submitted";
  if (s.cancelledAt) return "cancelled";
  return s.expiresAt <= now ? "expired" : "open";
}
export const options = (profile: Profile, currency: string) =>
  profile.methods.filter((m) => (currency === "XOF") !== (m === "hosted"));
export function validate(p: Profile) {
  assert(new Set(p.methods).size === p.methods.length, "invalid_request");
}
export function samePurchase(s: Session, p: Purchase) {
  assert(
    s.reference === p.reference &&
      s.amount === p.amount &&
      s.currency === p.currency,
    "idempotency_conflict",
  );
}
export function select(s: Session, p: Profile, c: Selection): Order {
  assert(
    c.consent && options(p, s.currency).includes(c.paymentMethod),
    "invalid_request",
  );
  assert((c.paymentMethod === "hosted") === !c.phone, "invalid_request");
  return {
    orderId: s.reference,
    amount: s.amount,
    currency: s.currency,
    method: c.paymentMethod,
    ...(c.phone ? { phone: c.phone.replace(/^\+?/, "+") } : {}),
  };
}
