import { createHash, randomBytes, randomUUID } from "node:crypto";
import { assert } from "../../../shared-kernel/rules";
import type { DB } from "../../../platform/postgres";
import type { Minted, Machine } from "../application/ports";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
export function mint(environment: "sandbox" | "live" = "sandbox"): Minted {
  const id = randomUUID(),
    prefix =
      (environment === "live" ? "prk_live_" : "prk_test_") + id.slice(0, 8);
  const secret = prefix + "_" + randomBytes(32).toString("base64url");
  return { id, prefix, secret, digest: hash(secret) };
}
export function apiDigest(key: string) {
  assert(/^prk_test_[a-f0-9]{8}_[\w-]{43}$/.test(key), "unauthorized");
  return hash(key);
}
export function liveDigest(key: string) {
  assert(/^prk_live_[a-f0-9]{8}_[\w-]{43}$/.test(key), "unauthorized");
  return hash(key);
}
// Revalidate writes under shared locks, so a committed revocation wins against a delayed call.
export async function machine(
  db: DB,
  digest: string,
  lock = false,
  environment: "sandbox" | "live" = "sandbox",
): Promise<Machine> {
  const table = environment === "live" ? "live_api_keys" : "merchant_keys";
  const {
    rows: [row],
  } = await db.query<Machine & { suspended: boolean }>(
    `SELECT k.id AS "keyId", k.tenant,k.scopes,t.suspended FROM ${table} k
 JOIN tenants t ON t.tenant=k.tenant
 WHERE k.digest=$1 AND k.revoked_at IS NULL AND k.expires_at>clock_timestamp()
 AND (k.retire_at IS NULL OR k.retire_at>clock_timestamp())` +
      (lock ? " FOR SHARE OF k,t" : ""),
    [digest],
  );
  assert(row, "unauthorized");
  assert(!row.suspended, "tenant_suspended");
  if (!lock)
    await db.query(
      `UPDATE ${table} SET last_used_at=now() WHERE tenant=$1 AND id=$2 AND (last_used_at IS NULL OR last_used_at < now()-interval '1 minute')`,
      [row.tenant, row.keyId],
    );
  return { tenant: row.tenant, keyId: row.keyId, digest, scopes: row.scopes };
}
