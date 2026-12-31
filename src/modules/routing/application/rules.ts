import { assert } from "../../../shared-kernel/rules";
import type { UnitOfWork } from "../../../shared-kernel/unit-of-work";
import type { Audit } from "../../audit/public-api";
import type { Accounts } from "../../merchants/public-api";
import {
  checkRule,
  decide,
  type Rule,
  type Snapshot,
  type Target,
} from "../domain/decision";
export interface Policies {
  current(tenant: string): Promise<{ version: number; policy: Rule }>;
  history(
    tenant: string,
  ): Promise<{ version: number; policy: Rule; created_at: Date }[]>;
  lock(tenant: string): Promise<void>;
  insert(tenant: string, version: number, rule: Rule): Promise<void>;
}
export type SnapshotFor = (rule: Rule, key: string, target: Target) => Snapshot;
type Dependencies = {
  policies: Policies;
  accounts: Accounts;
  audit: Audit;
  snapshot: SnapshotFor;
};
export async function plan(
  ports: Pick<Dependencies, "policies" | "snapshot">,
  tenant: string,
  target: Target,
  key: string,
  enabled: string[],
) {
  const { version, policy } = await ports.policies.current(tenant);
  return {
    version,
    routing: decide(
      policy,
      target,
      enabled,
      ports.snapshot(policy, key, target),
    ),
  };
}
export class Routing {
  constructor(private readonly run: UnitOfWork<Dependencies>) {}
  read(tenant: string) {
    return this.run(async ({ policies }) => ({
      ...(await policies.current(tenant)),
      history: await policies.history(tenant),
    }));
  }
  publish(tenant: string, expected: number, policy: Rule) {
    checkRule(policy);
    return this.run(async ({ policies, audit }) => {
      await policies.lock(tenant);
      const { version } = await policies.current(tenant);
      assert(version === expected, "stale_version");
      await policies.insert(tenant, version + 1, policy);
      await audit(tenant, "merchant", "publish", String(version + 1));
      return { version: version + 1, policy };
    });
  }
  preview(tenant: string, rule: Rule, request: Target, key: string) {
    checkRule(rule);
    return this.run(async ({ accounts, snapshot }) =>
      decide(
        rule,
        request,
        (await accounts.settings(tenant)).enabled,
        snapshot(rule, key, request),
      ),
    );
  }
}
