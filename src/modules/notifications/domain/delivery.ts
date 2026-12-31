import { assert } from "../../../shared-kernel/rules";
import type { Provider } from "./channel";

export const observations = [
  "sent",
  "delayed",
  "delivered",
  "failed",
  "bounced",
  "blocked",
  "complained",
] as const;
export const deliveries = [
  ...observations,
  "waiting",
  "conflict",
  "stopped",
  "unconfirmed",
] as const;
export type Observation = (typeof observations)[number];
export type Delivery = (typeof deliveries)[number];
export type Report = { reference: string; status: Observation; event?: string };

// A set of authenticated facts is independent of network arrival order.
export function assess(facts: readonly Observation[]): Delivery {
  if (facts.includes("complained")) return "complained";
  const failure = (["blocked", "bounced", "failed"] as const).find((s) =>
    facts.includes(s),
  );
  if (facts.includes("delivered")) return failure ? "conflict" : "delivered";
  return (
    failure ??
    (facts.includes("delayed")
      ? "delayed"
      : facts.includes("sent")
        ? "sent"
        : "waiting")
  );
}
export function hookPath(provider: Provider, channel: string) {
  return "/hooks/alerts/" + provider + "/" + channel;
}
export function validateSecret(
  provider: Provider,
  key: string,
  origin: string,
) {
  if (provider === "twilio") assert(origin, "notice_origin");
  const valid = {
    resend: /^whsec_[A-Za-z0-9+/]{22,}={0,2}$/,
    brevo: /^[A-Za-z0-9._~+/=-]{32,}$/,
    twilio: /^[A-Za-z0-9]{32}$/,
    djosend: /^[!-~]{16,}$/,
  };
  assert(valid[provider].test(key), "notice_secret");
}
