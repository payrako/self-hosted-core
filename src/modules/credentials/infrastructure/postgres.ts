import type { DB } from "../../../platform/postgres";
import { assert } from "../../../shared-kernel/rules";
import type { Admin, Records } from "../application/ports";
import type { Key, Credential, Context, Envelope } from "../domain/policy";

export function records(db: DB, { person, tenant }: Admin): Records {
  return {
    ...keyRecords(db, { person, tenant }, "sandbox"),
    async providers() {
      return (
        await db.query<Credential>(
          `SELECT provider,version,changed_at AS "changedAt",checked_at AS "checkedAt",used_at AS "usedAt",revoked_at AS "revokedAt"
      FROM provider_secrets WHERE tenant=$1 AND environment='sandbox' ORDER BY provider`,
          [tenant],
        )
      ).rows;
    },
    async write({ provider, version }, record) {
      await db.query(
        `INSERT INTO provider_secrets(tenant,provider,version,key_id,wrapped_key,ciphertext,changed_by)
    VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(tenant,environment,provider) DO UPDATE
    SET version=excluded.version,key_id=excluded.key_id,wrapped_key=excluded.wrapped_key,ciphertext=excluded.ciphertext,
    changed_by=excluded.changed_by,changed_at=now(),checked_at=NULL,revoked_at=NULL,used_at=NULL`,
        [
          tenant,
          provider,
          version,
          record.keyId,
          record.wrappedKey,
          record.ciphertext,
          person,
        ],
      );
    },
    async read(context: Context) {
      const record = await envelope(db, tenant, context.provider);
      assert(
        record && record.version === context.version && !record.revoked,
        "vault_unavailable",
      );
      return record;
    },
    async forget(provider) {
      await db.query(
        `UPDATE provider_secrets SET revoked_at=now(),changed_at=now(),changed_by=$3,version=version+1,
     key_id=NULL,wrapped_key=NULL,ciphertext=NULL,checked_at=NULL WHERE tenant=$1 AND provider=$2 AND environment='sandbox'`,
        [tenant, provider, person],
      );
    },
    async checked(provider) {
      await db.query(
        "UPDATE provider_secrets SET checked_at=now() WHERE tenant=$1 AND provider=$2 AND environment='sandbox'",
        [tenant, provider],
      );
    },
  };
}
export async function envelope(db: DB, tenant: string, provider: string) {
  return (
    await db.query<Envelope & { version: number; revoked: boolean }>(
      `SELECT key_id AS "keyId", wrapped_key AS "wrappedKey", ciphertext,version,revoked_at IS NOT NULL AS revoked
    FROM provider_secrets WHERE tenant=$1 AND provider=$2 AND environment='sandbox'`,
      [tenant, provider],
    )
  ).rows[0];
}
export async function usable(db: DB, tenant: string, provider: string) {
  const { rowCount } = await db.query(
    "SELECT 1 FROM provider_secrets WHERE tenant=$1 AND provider=$2 AND environment='sandbox' AND revoked_at IS NOT NULL",
    [tenant, provider],
  );
  assert(!rowCount, "credential_revoked");
}

import type { KeyStore } from "../application/manage";
export function keyRecords(
  db: DB,
  { person, tenant }: Admin,
  environment: "live" | "sandbox",
): KeyStore {
  const live = environment === "live";
  const table = live ? "live_api_keys" : "merchant_keys";
  const keyFields = `SELECT k.id,k.name,k.prefix,k.version,k.scopes,k.created_at AS "createdAt",k.expires_at AS "expiresAt",
 k.retire_at AS "retireAt",k.revoked_at AS "revokedAt",k.last_used_at AS "lastUsedAt",p.name AS creator
 FROM ${table} k JOIN people p ON p.id=k.creator WHERE k.tenant=$1`;
  return {
    async keys() {
      return (
        await db.query<Key>(
          keyFields +
            ` AND (k.id IN (
             SELECT id FROM ${table} WHERE tenant=$1 ORDER BY created_at DESC LIMIT 50
           ) OR (k.revoked_at IS NULL AND k.expires_at>now() AND (k.retire_at IS NULL OR k.retire_at>now())))
           ORDER BY k.created_at DESC`,
          [tenant],
        )
      ).rows;
    },
    async key(id) {
      return (
        await db.query<Key>(keyFields + " AND k.id=$2 FOR UPDATE OF k", [
          tenant,
          id,
        ])
      ).rows[0];
    },
    async insert(key, grant, days) {
      await db.query(
        `INSERT INTO ${table}(id,tenant,prefix,digest,name,scopes,creator,expires_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,now()+$8*interval '1 day')`,
        [
          key.id,
          tenant,
          key.prefix,
          key.digest,
          grant.name,
          grant.scopes,
          person,
          days,
        ],
      );
    },
    async revise(id, { name, scopes }) {
      await db.query(
        `UPDATE ${table} SET name=$3,scopes=$4,version=version+1 WHERE tenant=$1 AND id=$2`,
        [tenant, id, name, scopes],
      );
    },
    async retire(id, next, minutes) {
      await db.query(
        `UPDATE ${table} SET successor=$3,retire_at=least(expires_at,now()+$4*interval '1 minute'),version=version+1 WHERE tenant=$1 AND id=$2`,
        [tenant, id, next, minutes],
      );
    },
    async revoke(id) {
      await db.query(
        `UPDATE ${table} SET revoked_at=now(),version=version+1 WHERE tenant=$1 AND id=$2`,
        [tenant, id],
      );
    },
    async audit(operation, subject) {
      const action = live ? "live.key." + operation : operation;
      await db.query(
        "INSERT INTO credential_events(tenant,actor,action,subject) VALUES($1,$2,$3,$4)",
        [tenant, person, action, subject],
      );
      await db.query(
        `INSERT INTO access_history(person,organization,action,subject)
        SELECT $1,organization,$3,$2 FROM merchant_profiles WHERE tenant=$2`,
        [person, tenant, "credential." + action],
      );
    },
    async events() {
      return (
        await db.query(
          `SELECT e.action,e.subject,p.name AS actor,e.happened_at AS at
        FROM credential_events e LEFT JOIN people p ON p.id=e.actor WHERE e.tenant=$1 ${live ? "AND e.action LIKE 'live.%'" : "AND e.action NOT LIKE 'live.%'"} ORDER BY e.seq DESC LIMIT 50`,
          [tenant],
        )
      ).rows;
    },
  };
}
