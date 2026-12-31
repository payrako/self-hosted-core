import { customerContext } from "../modules/billing/public-api";
import { mandateContext } from "../modules/subscriptions/public-api";
import { noticeContext } from "../modules/notifications/public-api";
import { sourceContext } from "../modules/statement-sync/public-api";
import { destinationContext } from "../modules/webhooks/public-api";
import { pool, transaction } from "../platform/postgres";
import { keyring } from "../modules/credentials/infrastructure/envelope";
import { assert } from "../shared-kernel/rules";

export async function rotateLive(input: string) {
  const vault = keyring(input, "live");
  assert(vault.active, "vault_unavailable");
  let count = 0;
  for (const column of [null, "next_action", "hosted_reference"] as const) {
    for (;;) {
      const changed = await transaction(async (db) => {
        const result = await db.query(
          column
            ? `SELECT tenant,provider,id,version,${column} AS envelope FROM live_collections WHERE ${column}->>'keyId'<>$1 ORDER BY tenant,provider,id LIMIT 50 FOR UPDATE`
            : 'SELECT tenant,provider,version,key_id AS "keyId",wrapped_key AS "wrappedKey",ciphertext FROM live_provider_secrets WHERE key_id<>$1 AND revoked_at IS NULL ORDER BY tenant,provider LIMIT 50 FOR UPDATE',
          [vault.active],
        );
        for (const row of result.rows) {
          const { tenant, provider, version, id } = row;
          if (column) {
            const prefix = column === "next_action" ? "action:" : "request:";
            const next = vault.rewrap(
              { tenant, provider: prefix + provider + ":" + id, version },
              row.envelope,
            );
            await db.query(
              `UPDATE live_collections SET ${column}=${column} || $1::jsonb WHERE tenant=$2 AND provider=$3 AND id=$4`,
              [next, tenant, provider, id],
            );
          } else {
            const next = vault.rewrap(row, row);
            await db.query(
              "UPDATE live_provider_secrets SET key_id=$1,wrapped_key=$2 WHERE tenant=$3 AND provider=$4",
              [next.keyId, next.wrappedKey, tenant, provider],
            );
            await db.query(
              "INSERT INTO credential_events(tenant,action,subject) VALUES($1,'live.rewrap',$2)",
              [tenant, provider],
            );
          }
        }
        return result.rows.length;
      });
      count += changed;
      if (!changed) break;
    }
  }
  for (;;) {
    const changed = await transaction(async (db) => {
      const { rows } = await db.query(
        "SELECT tenant,version,envelope FROM live_destinations WHERE envelope->>'keyId'<>$1 ORDER BY tenant LIMIT 50 FOR UPDATE",
        [vault.active],
      );
      for (const { tenant, version, envelope } of rows) {
        const next = vault.rewrap(
          destinationContext(tenant, version),
          envelope,
        );
        await db.query(
          "UPDATE live_destinations SET envelope=envelope || $2::jsonb WHERE tenant=$1",
          [tenant, next],
        );
        await db.query(
          "INSERT INTO credential_events(tenant,action,subject) VALUES($1,'live.rewrap','webhooks')",
          [tenant],
        );
      }
      return rows.length;
    });
    count += changed;
    if (!changed) break;
  }
  for (;;) {
    const changed = await transaction(async (db) => {
      const { rows } = await db.query(
        `SELECT tenant,id,binding,key_version AS "keyVersion",envelope FROM statement_sources WHERE envelope->>'keyId'<>$1 ORDER BY tenant,id LIMIT 50 FOR UPDATE`,
        [vault.active],
      );
      for (const row of rows) {
        const next = vault.rewrap(sourceContext(row), row.envelope);
        await db.query(
          "UPDATE statement_sources SET envelope=envelope || $3::jsonb WHERE tenant=$1 AND id=$2",
          [row.tenant, row.id, next],
        );
        await db.query(
          "INSERT INTO credential_events(tenant,action,subject) VALUES($1,'live.rewrap','statements')",
          [row.tenant],
        );
      }
      return rows.length;
    });
    count += changed;
    if (!changed) break;
  }
  for (;;) {
    const changed = await transaction(async (db) => {
      const { rows } = await db.query(
        "SELECT tenant,id,provider,key_version,envelope FROM notice_channels WHERE envelope->>'keyId'<>$1 ORDER BY tenant,id LIMIT 50 FOR UPDATE",
        [vault.active],
      );
      for (const row of rows) {
        const { tenant, id, provider, key_version, envelope } = row;
        const next = vault.rewrap(
          noticeContext(tenant, id, provider, key_version),
          envelope,
        );
        await db.query(
          "UPDATE notice_channels SET envelope=envelope || $3::jsonb WHERE tenant=$1 AND id=$2",
          [tenant, id, next],
        );
        await db.query(
          "INSERT INTO credential_events(tenant,action,subject) VALUES($1,'live.rewrap','notifications')",
          [tenant],
        );
      }
      return rows.length;
    });
    count += changed;
    if (!changed) break;
  }
  for (;;) {
    const changed = await transaction(async (db) => {
      const { rows } = await db.query(
        "SELECT tenant,id,provider,store_id AS store,mandate FROM live_subscriptions WHERE mandate->>'keyId'<>$1 ORDER BY tenant,id LIMIT 50 FOR UPDATE",
        [vault.active],
      );
      for (const row of rows) {
        const next = vault.rewrap(mandateContext(row), row.mandate);
        await db.query(
          "UPDATE live_subscriptions SET mandate=mandate || $3::jsonb WHERE tenant=$1 AND id=$2",
          [row.tenant, row.id, next],
        );
        await db.query(
          "INSERT INTO credential_events(tenant,action,subject) VALUES($1,'live.rewrap','subscriptions')",
          [row.tenant],
        );
      }
      return rows.length;
    });
    count += changed;
    if (!changed) break;
  }
  for (;;) {
    const changed = await transaction(async (db) => {
      const { rows } = await db.query(
        "SELECT tenant,subscription_id AS id,customer FROM billing_accounts WHERE customer->>'keyId'<>$1 ORDER BY tenant,id LIMIT 50 FOR UPDATE",
        [vault.active],
      );
      for (const row of rows) {
        const next = vault.rewrap(
          customerContext(row.tenant, row.id),
          row.customer,
        );
        await db.query(
          "UPDATE billing_accounts SET customer=customer || $3::jsonb WHERE tenant=$1 AND subscription_id=$2",
          [row.tenant, row.id, next],
        );
        await db.query(
          "INSERT INTO credential_events(tenant,action,subject) VALUES($1,'live.rewrap','billing')",
          [row.tenant],
        );
      }
      return rows.length;
    });
    count += changed;
    if (!changed) break;
  }
  return count;
}
if (require.main === module) {
  assert(process.env.PAYRAKO_ENV === "merchant-live", "invalid_live_config");
  rotateLive(process.env.PAYRAKO_LIVE_KEYS ?? "")
    .then((n) => console.log("Live records rewrapped", n))
    .catch(() => {
      console.error("Keep both live keys and check configuration.");
      process.exitCode = 1;
    })
    .finally(() => pool.end());
}
