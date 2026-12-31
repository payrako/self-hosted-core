import { assert } from "../../../shared-kernel/rules";
import type { UnitOfWork } from "../../../shared-kernel/unit-of-work";
import {
  keyState,
  changeable,
  grant,
  type Change,
  type Grant,
} from "../domain/policy";
import type { Session, Policy } from "./ports";

export class Credentials {
  constructor(
    private readonly run: UnitOfWork<Session>,
    private readonly policy: Policy,
  ) {}
  list() {
    return this.run(async ({ records, now, paused }) => ({
      environment: "sandbox" as const,
      paused,
      available: this.policy.vault.available(),
      keys: (await records.keys()).map((k) => ({
        ...k,
        state: keyState(k, now),
      })),
      profiles: this.policy.providers.map(({ id, fields, mode }) => ({
        id,
        fields,
        mode,
      })),
      credentials: await records.providers(),
      events: await records.events(),
    }));
  }
  change(command: Change) {
    return this.run(async ({ records, admin, now, paused, disconnect }) => {
      const { tenant } = admin;
      // Emergency removals remain possible when new activity has been suspended.
      assert(
        !paused || command.action === "revoke" || command.action === "forget",
        "tenant_suspended",
      );
      if (!("provider" in command))
        return manageKey(records, now, this.policy.mint, command);
      const finish = async (subject: string) => {
        await records.audit(command.action, subject);
        return { ok: true as const };
      };
      const { provider, version } = command;
      const existing = (await records.providers()).find(
        (c) => c.provider === provider,
      );
      assert((existing?.version ?? 0) === version, "stale_version");
      if (command.action !== "store")
        assert(existing && !existing.revokedAt, "not_found");
      if (command.action === "forget") {
        await records.forget(provider);
        await disconnect(provider);
        return finish(provider);
      }
      const spec = this.policy.providers.find((item) => item.id === provider);
      assert(spec, "unknown_connector");
      const vault = this.policy.vault;
      assert(vault.available(), "vault_unavailable");
      if (command.action === "store") {
        assert(
          !spec.provision || !Object.keys(command.values).length,
          "invalid_credentials_format",
        );
        const material = spec.provision?.(tenant) ?? command.values;
        spec.validate(tenant, material);
        const context = { tenant, provider, version: version + 1 };
        const record = vault.seal(context, material);
        spec.validate(tenant, vault.open(context, record));
        await records.write(context, record);
      } else {
        const context = { tenant, provider, version };
        spec.validate(tenant, vault.open(context, await records.read(context)));
        await records.checked(provider);
      }
      return finish(provider);
    });
  }
}

export type KeyChange = Exclude<Change, { provider: string }>;
export type KeyStore = Pick<
  Session["records"],
  | "keys"
  | "key"
  | "insert"
  | "revoke"
  | "revise"
  | "retire"
  | "events"
  | "audit"
>;
export async function manageKey(
  records: KeyStore,
  now: Date,
  mint: Policy["mint"],
  command: KeyChange,
) {
  const finish = async (subject: string) => {
    await records.audit(command.action, subject);
    return { ok: true as const };
  };
  const issue = async (input: Grant, days: number) => {
    const { secret, ...publicKey } = mint();
    await records.insert(publicKey, grant(input), days);
    return { id: publicKey.id, secret };
  };
  if (command.action === "issue") {
    const keys = await records.keys();
    assert(
      keys.filter((k) => keyState(k, now) === "active").length < 20,
      "key_limit",
    );
    const fresh = await issue(command, command.days);
    await finish(fresh.id);
    return fresh;
  }
  {
    const old = changeable(
      await records.key(command.id),
      command.version,
      now,
      command.action === "revoke",
    );
    if (command.action === "rotate") {
      const fresh = await issue(old, command.days);
      await records.retire(old.id, fresh.id, command.overlap);
      await finish(old.id);
      return fresh;
    }
    if (command.action === "edit") await records.revise(old.id, grant(command));
    else await records.revoke(old.id);
    return finish(old.id);
  }
}
