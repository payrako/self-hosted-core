import { transaction, type DB } from "../platform/postgres";
import { assert } from "../shared-kernel/rules";
import { identityStore } from "../modules/identity/infrastructure/postgres";
import { membership } from "../modules/organizations/infrastructure/teams";
import { manager, type Role } from "../modules/organizations/public-api";
import {
  selection,
  type Admission,
  type Choice,
} from "../modules/merchants/domain/environment";
import { Environments } from "../modules/merchants/application/environments";
import {
  currentChoice,
  saveChoice,
} from "../modules/merchants/infrastructure/environments";

export const available: Admission = (tenant, manage) => {
  if (!manage) return "role";
  const value = process.env.PAYRAKO_CONSOLE_PRODUCTION?.trim();
  if (!value) return "disabled";
  return value === "managed" ||
    value.split(",").some((id) => id.trim() === tenant)
    ? "available"
    : "restricted";
};

export const environments = new Environments(
  ({ digest, person }, input, apply) =>
    transaction(async (db) => {
      const who = await identityStore(db).identify(digest, true);
      assert(
        person === who.person && who.session === input.session,
        "unauthorized",
      );
      const role = await membership(db, person, input.merchant, true);
      const stored = await currentChoice(db, who.session, input.merchant, true);
      return apply({
        stored,
        production: available(input.merchant, manager(role)),
        save: (next) =>
          saveChoice(db, person, who.session, input.merchant, next),
      });
    }),
);

export async function checkChoice(
  db: DB,
  tenant: string,
  role: Role,
  session: string,
  expected: Choice,
  serialize = false,
) {
  const row = await currentChoice(db, session, tenant, serialize);
  const current = selection(row, available(tenant, manager(role)));
  assert(
    current.environment === expected.environment &&
      current.version === expected.version,
    "environment_changed",
  );
}
