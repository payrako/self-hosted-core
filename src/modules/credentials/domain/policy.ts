import { assert } from "../../../shared-kernel/rules";
import type { OperationKind } from "../../../shared-kernel/operations";

export const scopes = [
  "read",
  "payments",
  "refunds",
  "transfers",
  "subscriptions",
  "disputes",
  "webhooks",
  "routing",
] as const;
export type Scope =
  (typeof scopes)[number] | "billing" | "fiscal" | "reconciliation";
export const operationScope: Record<OperationKind, Scope> = {
  payment: "payments",
  capture: "payments",
  cancel: "payments",
  refund: "refunds",
  transfer: "transfers",
  payout: "transfers",
  split: "transfers",
  recurring: "subscriptions",
};
export type Grant = { name: string; scopes: Scope[] };
export type Key = Grant & {
  id: string;
  prefix: string;
  version: number;
  createdAt: Date;
  expiresAt: Date;
  retireAt: Date | null;
  revokedAt: Date | null;
  lastUsedAt: Date | null;
  creator: string;
};
export function keyState(key: Key, now: Date) {
  if (key.revokedAt) return "revoked";
  if (key.expiresAt <= now) return "expired";
  if (key.retireAt) return key.retireAt <= now ? "replaced" : "retiring";
  return "active";
}
export function changeable(
  key: Key | undefined,
  version: number,
  now: Date,
  revoke = false,
) {
  assert(key, "not_found");
  assert(key.version === version, "stale_version");
  const state = keyState(key, now);
  assert(
    state === "active" || (revoke && state === "retiring"),
    "inactive_key",
  );
  return key;
}
export function grant(input: Grant): Grant {
  const set = new Set(input.scopes);
  assert(set.size === input.scopes.length && set.has("read"), "invalid_scope");
  return {
    name: input.name,
    scopes: [
      ...scopes,
      "billing" as const,
      "fiscal" as const,
      "reconciliation" as const,
    ].filter((scope) => set.has(scope)),
  };
}
export type Material = Readonly<Record<string, string>>;
export type ProviderSpec = {
  id: string;
  fields: readonly string[];
  mode: "emulator" | "hosted";
};
export type Provider = ProviderSpec & {
  provision?: (tenant: string) => Material;
  validate: (tenant: string, material: Material) => void;
};
export type Credential = {
  provider: string;
  version: number;
  changedAt: Date;
  checkedAt: Date | null;
  usedAt: Date | null;
  revokedAt: Date | null;
};
export type Context = { tenant: string; provider: string; version: number };
export type Envelope = {
  keyId: string;
  wrappedKey: string;
  ciphertext: string;
};
export type Change =
  | ({ action: "issue"; days: number } & Grant)
  | ({ action: "edit"; id: string; version: number } & Grant)
  | {
      action: "rotate";
      id: string;
      version: number;
      days: number;
      overlap: number;
    }
  | { action: "revoke"; id: string; version: number }
  | { action: "store"; provider: string; version: number; values: Material }
  | { action: "check" | "forget"; provider: string; version: number };
