import { assert } from "../../../shared-kernel/rules";
import type { UnitOfWork } from "../../../shared-kernel/unit-of-work";
import type { Audit } from "../../audit/public-api";
export type Settings = {
  enabled: string[];
  suspended: boolean;
  daily_limit: number;
};
export interface Accounts {
  settings(tenant: string): Promise<Settings>;
  consume(tenant: string, limit: number): Promise<boolean>;
  setEnabled(tenant: string, provider: string, enabled: boolean): Promise<void>;
}
export async function admit(accounts: Accounts, tenant: string, root: boolean) {
  const account = await accounts.settings(tenant);
  if (root) {
    assert(!account.suspended, "tenant_suspended");
    assert(
      await accounts.consume(tenant, account.daily_limit),
      "quota_exhausted",
    );
  }
  return account;
}
export class Merchants {
  constructor(
    private readonly run: UnitOfWork<{ accounts: Accounts; audit: Audit }>,
    private readonly providers: readonly string[],
  ) {}
  get(tenant: string) {
    return this.run(({ accounts }) => accounts.settings(tenant));
  }
  update(tenant: string, provider: string, enabled: boolean) {
    assert(this.providers.includes(provider), "unknown_connector");
    return this.run(async ({ accounts, audit }) => {
      await accounts.setEnabled(tenant, provider, enabled);
      await audit(
        tenant,
        "merchant",
        enabled ? "connect" : "disconnect",
        provider,
      );
      return accounts.settings(tenant);
    });
  }
}
