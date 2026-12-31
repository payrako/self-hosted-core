import { Credentials, type Provider } from "../modules/credentials/public-api";
import {
  records,
  usable,
} from "../modules/credentials/infrastructure/postgres";
import { mint } from "../modules/credentials/infrastructure/keys";
import { loadVault } from "../modules/credentials/infrastructure/envelope";
import { resolveWith } from "../modules/credentials/infrastructure/resolve";
import type { ConsoleCredentials } from "../modules/credentials/presentation/controller";
import {
  hostedFor,
  hostedProfiles,
} from "../modules/connectors/infrastructure/hosted-credentials";
import { transaction, lock, type DB } from "../platform/postgres";
import { accountStore } from "../modules/merchants/infrastructure/postgres";
import { managerSession, confirmManager, recheck } from "./access";
import { catalog } from "../psp";

const vault = loadVault();
export const resolveCredential = resolveWith(vault);
export const hostedForMerchant = (
  tenant: string,
  provider: "stripe" | "adyen",
) => hostedFor(resolveCredential, tenant, provider);
const providers: Provider[] = [...hostedProfiles];
for (const id of catalog.providers) {
  const connector = catalog.connector(id);
  if (connector.mode !== "sandbox" || !connector.credentials) continue;
  const { fields, provision, validate } = connector.credentials;
  providers.push({ id, fields, provision, validate, mode: "emulator" });
}
const serialize = (db: DB, tenant: string) => lock(db, "credentials:" + tenant);
export function managedAccounts(db: DB) {
  const store = accountStore(db);
  return {
    ...store,
    async setEnabled(tenant: string, provider: string, enabled: boolean) {
      if (enabled && tenant !== "demo" && tenant !== "second") {
        await serialize(db, tenant);
        await usable(db, tenant, provider);
      }
      return store.setEnabled(tenant, provider, enabled);
    },
  };
}
export const consoleCredentials: ConsoleCredentials = {
  confirm: confirmManager,
  current() {
    const admin = managerSession();
    return new Credentials(
      (command) =>
        transaction(async (db) => {
          await recheck(db);
          await serialize(db, admin.tenant);
          const accounts = accountStore(db);
          const { suspended } = await accounts.settings(admin.tenant);
          const {
            rows: [{ now }],
          } = await db.query("SELECT clock_timestamp() AS now");
          return command({
            admin,
            now,
            paused: suspended,
            records: records(db, admin),
            disconnect: (provider) =>
              accounts.setEnabled(admin.tenant, provider, false),
          });
        }),
      { providers, mint, vault },
    );
  },
};
