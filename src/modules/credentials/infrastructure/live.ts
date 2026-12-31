import type { DB } from "../../../platform/postgres";
import { assert } from "../../../shared-kernel/rules";
import type { Sealer } from "../application/ports";
import type { Envelope } from "../domain/policy";
import type { LiveAccount, Outlet } from "../../connectors/public-api";

type Slot = { tenant: string; provider: string };
type Binding = { version: number; store: Outlet };
export function liveVault(
  db: DB,
  vault: Sealer,
  { tenant, provider }: Slot,
  actor: string | null,
) {
  const args = [tenant, provider];
  return {
    async binding() {
      return (
        await db.query<
          Binding & {
            changedAt: Date;
            checkedAt: Date | null;
            usedAt: Date | null;
            webhook: boolean;
            revoked: boolean;
          }
        >(
          `SELECT version,json_build_object('id',store_id,'name',store_name) AS store,webhook,changed_at AS "changedAt",checked_at AS "checkedAt",used_at AS "usedAt",revoked_at IS NOT NULL AS revoked
    FROM live_provider_secrets WHERE tenant=$1 AND provider=$2`,
          args,
        )
      ).rows[0];
    },
    async resolve({ version, store }: Binding) {
      const record = (
        await db.query<Envelope>(
          `UPDATE live_provider_secrets SET used_at=clock_timestamp()
     WHERE tenant=$1 AND provider=$2 AND version=$3 AND revoked_at IS NULL AND store_id=$4
     RETURNING key_id AS "keyId",wrapped_key AS "wrappedKey",ciphertext`,
          [...args, version, store.id],
        )
      ).rows[0];
      assert(record, "credential_revoked");
      const account = vault.open({ tenant, provider, version }, record);
      assert(
        account.storeId === store.id &&
          account.apiKey &&
          account.successUrl &&
          account.errorUrl,
        "vault_unavailable",
      );
      return {
        storeId: store.id,
        apiKey: account.apiKey,
        apiKeyId: account.apiKeyId,
        merchantAccount: account.merchantAccount,
        livePrefix: account.livePrefix,
        successUrl: account.successUrl,
        errorUrl: account.errorUrl,
        webhookSecret: account.webhookSecret,
      };
    },
    async replace(store: Outlet, version: number, account: LiveAccount) {
      const record = vault.seal({ tenant, provider, version }, account);
      await db.query(
        `INSERT INTO live_provider_secrets(tenant,provider,version,store_id,store_name,webhook,key_id,wrapped_key,ciphertext,changed_by,checked_at)
   VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,now())
   ON CONFLICT(tenant,provider) DO UPDATE SET version=excluded.version,store_id=excluded.store_id,store_name=excluded.store_name,webhook=excluded.webhook,
   key_id=excluded.key_id,wrapped_key=excluded.wrapped_key,ciphertext=excluded.ciphertext,changed_by=excluded.changed_by,
   changed_at=now(),checked_at=now(),used_at=NULL,revoked_at=NULL`,
        [
          ...args,
          version,
          store.id,
          store.name,
          !!account.webhookSecret,
          record.keyId,
          record.wrappedKey,
          record.ciphertext,
          actor,
        ],
      );
    },
    async checked() {
      await db.query(
        "UPDATE live_provider_secrets SET checked_at=now() WHERE tenant=$1 AND provider=$2",
        args,
      );
    },
    async remove() {
      await db.query(
        `UPDATE live_provider_secrets SET key_id=NULL,wrapped_key=NULL,ciphertext=NULL,webhook=false,
    version=version+1,changed_at=now(),revoked_at=now(),changed_by=$3,checked_at=NULL WHERE tenant=$1 AND provider=$2`,
        [...args, actor],
      );
    },
  };
}
