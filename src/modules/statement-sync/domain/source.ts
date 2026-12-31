import { assert, Problem } from "../../../shared-kernel/rules";

export const drivers = [
  "qonto",
  "stripe",
  "adyen",
  "bank_feed",
  "payout_feed",
] as const;
export type Driver = (typeof drivers)[number];
export type Account = { provider: string; store: string };
export type Base = { driver: Driver; label: string; minutes: number };
export type Setup = Base &
  (
    | {
        driver: "qonto";
        login: string;
        account: string;
        since: string;
        secret: string;
      }
    | { driver: "stripe"; store: string; since: string; secret: string }
    | { driver: "adyen"; store: string; next: number; secret: string }
    | { driver: "bank_feed"; endpoint: string; next: number; secret: string }
    | ({
        driver: "payout_feed";
        endpoint: string;
        next: number;
        secret: string;
      } & Account)
  );
export type State = "active" | "paused" | "attention" | "removed";
export type Source = Base & {
  id: string;
  tenant: string;
  actor: string;
  provider: string | null;
  store: string | null;
  host: string;
  binding: string;
  state: State;
  version: number;
  keyVersion: number;
  origin: number;
  position: number;
  failures: number;
  busy: boolean;
};
export type Change =
  | { action: "create"; setup: Setup }
  | ({ id: string; version: number } & (
      | { action: "pause" | "resume" | "run" | "disconnect" }
      | { action: "rotate"; secret: string }
      | { action: "schedule"; minutes: number }
    ));
export const hosts = {
  qonto: "thirdparty.qonto.com",
  stripe: "api.stripe.com",
  adyen: "ca-live.adyen.com",
};
export function sourceContext(
  s: Pick<Source, "tenant" | "id" | "binding" | "keyVersion">,
) {
  return {
    tenant: s.tenant,
    provider: "statements:" + s.id + ":" + s.binding,
    version: s.keyVersion,
  };
}
export function checkSecret(driver: Driver, secret: string) {
  assert(/^[!-~]{16,1024}$/.test(secret), "invalid_request");
  if (driver === "stripe")
    assert(/^rk_live_[a-zA-Z0-9_]+$/.test(secret), "report_key");
  else
    assert(!/^(?:[sr]k_(?:test|live)_|prk_|whsec_)/.test(secret), "report_key");
}
export function transition(
  s: Source,
  change: Exclude<Change, { action: "create" }>,
) {
  assert(
    s.version === change.version && s.state !== "removed",
    "stale_version",
  );
  switch (change.action) {
    case "disconnect":
      return "removed";
    case "pause":
      assert(s.state !== "paused", "stale_version");
      return "paused";
    case "resume":
      assert(s.state === "paused", "stale_version");
      return "active";
    case "rotate":
      checkSecret(s.driver, change.secret);
      return s.state === "paused" ? "paused" : "active";
    case "schedule":
      assert(!s.busy, "sync_busy");
      return s.state;
    case "run":
      assert(!s.busy, "sync_busy");
      assert(s.state !== "paused", "sync_paused");
      return "active";
  }
}
export const day = 86400;
export function windowFor(
  source: Pick<Source, "driver" | "position" | "origin">,
  now: number,
) {
  // Re-read a small overlap for bank updates and a longer one for late Stripe outcomes.
  const lag = source.driver === "stripe" ? 7 * day : 300;
  const start = Math.max(source.origin, source.position - lag);
  const until = Math.max(
    source.position,
    Math.min(now - 120, source.position + 7 * day),
  );
  return { start, until, more: until < now - 120 };
}
export class Transient extends Problem {
  constructor(
    code: string,
    readonly retryAfter = 0,
  ) {
    super(code);
  }
}
const known = new Set([
  "report_key",
  "sync_account",
  "sync_blocked",
  "sync_format",
  "sync_large",
  "sync_sequence",
  "sync_conflict",
  "sync_access",
  "sync_pending",
  "sync_rate",
  "sync_remote",
  "sync_network",
  "vault_unavailable",
]);
export function failure(error: unknown, attempt: number) {
  const reason = error instanceof Problem ? error.code : "";
  const code = known.has(reason)
    ? reason
    : reason === "settlement_duplicate"
      ? "sync_conflict"
      : reason.startsWith("settlement_")
        ? "sync_format"
        : "sync_internal";
  const retry = error instanceof Transient && attempt < 6;
  const delay = retry
    ? Math.max(
        Math.min(3600, 60 * 2 ** (attempt - 1)),
        Math.min(86400, error.retryAfter),
      )
    : 0;
  return { code, delay };
}
