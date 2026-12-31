import { pool, transaction } from "../platform/postgres";
import { loadVault } from "../modules/credentials/infrastructure/envelope";
import { checkConfig } from "../modules/identity/public-api";
import { assert } from "../shared-kernel/rules";
export async function rewrap(vault: ReturnType<typeof loadVault>) {
  checkConfig();
  assert(vault.active, "vault_unavailable");
  let count = 0;
  for (;;) {
    const done = await transaction(async (db) => {
      const result = await db.query(
        `SELECT tenant,provider,version,ciphertext,key_id AS "keyId",wrapped_key AS "wrappedKey" FROM provider_secrets
    WHERE key_id<>$1 AND environment='sandbox' AND revoked_at IS NULL ORDER BY tenant,provider LIMIT 50 FOR UPDATE`,
        [vault.active],
      );
      for (const row of result.rows) {
        const next = vault.rewrap(row, row);
        await db.query(
          "UPDATE provider_secrets SET wrapped_key=$1,key_id=$2 WHERE tenant=$3 AND provider=$4 AND environment='sandbox'",
          [next.wrappedKey, next.keyId, row.tenant, row.provider],
        );
        await db.query(
          "INSERT INTO credential_events(tenant,action,subject) VALUES($1,'rewrap',$2)",
          [row.tenant, row.provider],
        );
      }
      return result.rows.length;
    });
    count += done;
    if (!done) return count;
  }
}
if (require.main === module)
  Promise.resolve()
    .then(() => rewrap(loadVault()))
    .then((count) => console.log("Rewrapped records", count))
    .catch(() => {
      console.error(
        "Vault rotation stopped. Keep both keys and verify configuration.",
      );
      process.exitCode = 1;
    })
    .finally(() => pool.end());
