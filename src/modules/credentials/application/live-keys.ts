import type { UnitOfWork } from "../../../shared-kernel/unit-of-work";
import { assert } from "../../../shared-kernel/rules";
import { keyState } from "../domain/policy";
import type { Policy } from "./ports";
import { manageKey, type KeyChange, type KeyStore } from "./manage";

import { reviseLimits, type ApiLimits, type Ceilings } from "../domain/limits";
type Session = {
  limits: ApiLimits;
  save(limits: ApiLimits): Promise<void>;
  records: KeyStore;
  now: Date;
  paused: boolean;
  enabled: boolean;
  refunds: boolean;
  disputes: boolean;
  subscriptions: boolean;
  billing: boolean;
  mfa: boolean;
  usedToday(): Promise<number>;
};
export class LiveKeys {
  constructor(
    private readonly run: UnitOfWork<Session>,
    private readonly mint: Policy["mint"],
    private readonly limits: Ceilings & { requestsPerMinute: number },
  ) {}
  snapshot() {
    return this.run(
      async ({
        records,
        now,
        paused,
        enabled,
        refunds,
        disputes,
        subscriptions,
        billing,
        mfa,
        usedToday,
        limits,
      }) => ({
        environment: "live" as const,
        paused,
        enabled,
        refundsAvailable: refunds,
        disputesAvailable: disputes,
        subscriptionsAvailable: subscriptions,
        billingAvailable: billing,
        mfa,
        ...limits,
        requestsPerMinute: this.limits.requestsPerMinute,
        ceilings: {
          dailyLimit: this.limits.dailyLimit,
          directMax: this.limits.directMax,
          hostedMax: this.limits.hostedMax,
        },
        usedToday: await usedToday(),
        keys: (await records.keys()).map((k) => ({
          ...k,
          state: keyState(k, now),
        })),
        events: await records.events(),
      }),
    );
  }
  change(change: KeyChange | (ApiLimits & { action: "limits" })) {
    return this.run(
      async ({
        records,
        now,
        paused,
        enabled,
        refunds,
        disputes,
        subscriptions,
        billing,
        mfa,
        limits,
        save,
      }) => {
        if (change.action !== "revoke") {
          assert(enabled, "merchant_api_disabled");
          assert(!paused, "tenant_suspended");
          assert(mfa, "mfa_setup_required");
          if ("scopes" in change && change.scopes.includes("fiscal"))
            assert(change.scopes.includes("billing"), "invalid_scope");
          if ("scopes" in change && change.scopes.includes("billing"))
            assert(billing, "invalid_request");
          if ("scopes" in change && change.scopes.includes("subscriptions"))
            assert(subscriptions, "invalid_request");
          if ("scopes" in change && change.scopes.includes("disputes"))
            assert(disputes, "invalid_request");
          if ("scopes" in change && change.scopes.includes("refunds"))
            assert(refunds, "invalid_request");
          if ("scopes" in change)
            assert(
              change.scopes.every(
                (s) =>
                  s === "read" ||
                  s === "reconciliation" ||
                  s === "payments" ||
                  s === "refunds" ||
                  s === "fiscal" ||
                  s === "billing" ||
                  s === "subscriptions" ||
                  s === "disputes",
              ),
              "invalid_scope",
            );
        }
        if (change.action === "limits") {
          const next = reviseLimits(limits, change, this.limits);
          await save(next);
          await records.audit("limits", String(next.version));
          return { ok: true as const };
        }
        return manageKey(records, now, this.mint, change);
      },
    );
  }
}
