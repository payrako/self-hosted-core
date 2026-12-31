import { available, checkChoice } from "./environments";
import { choices } from "../modules/merchants/infrastructure/environments";
import {
  selection,
  type Environment,
} from "../modules/merchants/domain/environment";
import { countries } from "../transport/v1/access";
import type { Request, Response, NextFunction } from "express";
import { transaction, type DB } from "../platform/postgres";
import { apiDigest, machine } from "../modules/credentials/infrastructure/keys";
import { machineContext, actorContext } from "../platform/actor";
import { assert, Problem } from "../shared-kernel/rules";
import { Identity } from "../modules/identity/application/identity";
import {
  identityStore,
  limit,
} from "../modules/identity/infrastructure/postgres";
import {
  secrets,
  privateDigest,
} from "../modules/identity/infrastructure/secrets";
import { queueMail } from "../modules/identity/infrastructure/mail";
import type { ConsoleAccess } from "../modules/identity/presentation/controller";
import {
  Directory,
  manager,
  type Role,
} from "../modules/organizations/public-api";
import {
  workspace,
  teamStore,
  membership,
} from "../modules/organizations/infrastructure/teams";
import { profiles } from "../modules/merchants/infrastructure/profiles";

export const identity = new Identity(
  (run) => transaction((db) => run({ identities: identityStore(db) })),
  secrets,
  privateDigest,
);
export const access: ConsoleAccess = {
  digest: secrets.digest,
  limit,
  workspace: (digest) =>
    transaction(async (db) => {
      await db.query(
        "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY",
      );
      const store = identityStore(db);
      const me = await store.identify(digest);
      const teams = await workspace(db, me.person, me.email);
      const state = await choices(db, me.session);
      return {
        ...teams,
        organizations: teams.organizations.map((team) => ({
          ...team,
          merchants: team.merchants.map((merchant) => ({
            ...merchant,
            selection: selection(
              state.get(merchant.id),
              available(merchant.id, !team.archived && team.permissions.manage),
            ),
          })),
        })),
        me,
        countries,
        sessions: await store.sessions(me.person),
      };
    }),
  directory: (digest) =>
    new Directory((run) =>
      transaction((db) =>
        run({
          teams: teamStore(db, queueMail),
          profiles: profiles(db),
          authorize: () => identityStore(db).identify(digest, true),
        }),
      ),
    ),
};
// Resolve the selected scope from a session, never from the fixture API key.
export async function personalSession(
  req: Request,
  res: Response,
  next: NextFunction,
  runtime: Environment = "sandbox",
) {
  const auth = req.headers.authorization;
  if (auth?.startsWith("Bearer prk_test_") && req.path.startsWith("/v1/")) {
    try {
      assert(
        !/^\/v1\/(auth|security|organizations|workspace|credentials|environment)\/?$/i.test(
          req.path,
        ),
        "forbidden",
      );
      assert(
        req.get("Payrako-Environment") === undefined ||
          req.get("Payrako-Environment") === "sandbox",
        "forbidden",
      );
      const digest = apiDigest(auth.slice(7));
      const principal = await transaction((db) => machine(db, digest));
      const requested = req.get("Payrako-Merchant");
      assert(
        (requested === undefined || requested === principal.tenant) &&
          req.get("Payrako-Person") === undefined,
        "forbidden",
      );
      return machineContext.run(principal, next);
    } catch (e) {
      const code = e instanceof Problem ? e.code : "internal_error";
      res
        .status(
          code === "unauthorized" ? 401 : code === "internal_error" ? 500 : 403,
        )
        .json({ code, requestId: res.getHeader("x-request-id") });
      return;
    }
  }
  if (
    !auth?.startsWith("Bearer usr_") ||
    !req.path.startsWith("/v1/") ||
    /^\/v1\/(auth|workspace|organizations|security|environment)\/?$/.test(
      req.path,
    )
  )
    return next();
  try {
    const digest = secrets.digest(auth.slice(7)),
      tenant = req.get("Payrako-Merchant");
    const ctx = await transaction(async (db) => {
      const me = await identityStore(db).identify(digest);
      assert(
        tenant &&
          (!req.get("Payrako-Person") ||
            req.get("Payrako-Person") === me.person),
        "forbidden",
      );
      const role = await membership(db, me.person, tenant);
      const mode = req.get("Payrako-Environment"),
        rev = req.get("Payrako-Revision"),
        session = req.get("Payrako-Session");
      const scoped =
        process.env.PAYRAKO_CONSOLE_PRODUCTION !== undefined ||
        process.env.PAYRAKO_ENV === "merchant-live" ||
        mode !== undefined ||
        rev !== undefined ||
        session !== undefined;
      const choice = scoped
        ? { environment: runtime, version: Number(rev), session: me.session }
        : undefined;
      if (choice) {
        assert(
          req.get("Payrako-Person") === me.person &&
            mode === runtime &&
            session === me.session &&
            rev !== undefined &&
            /^(0|[1-9][0-9]{0,9})$/.test(rev),
          "environment_changed",
        );
        await checkChoice(db, tenant, role, me.session, choice);
      }
      return { person: me.person, digest, tenant, role, choice };
    });
    return actorContext.run(ctx, next);
  } catch (e) {
    const code = e instanceof Problem ? e.code : "internal_error";
    res
      .status(
        code === "unauthorized"
          ? 401
          : code === "forbidden"
            ? 403
            : code === "environment_changed"
              ? 409
              : 500,
      )
      .json({ code, requestId: res.getHeader("x-request-id") });
  }
}
// Hold share locks until each payment command commits. A demotion races safely with a queued request.
export async function recheck(db: DB) {
  const grant = machineContext.getStore();
  if (grant) {
    const current = await machine(db, grant.digest, true);
    assert(
      grant.keyId === current.keyId &&
        grant.tenant === current.tenant &&
        grant.scopes.join() === current.scopes.join(),
      "forbidden",
    );
  }
  const ctx = actorContext.getStore();
  if (!ctx) return;
  const me = await identityStore(db).identify(ctx.digest, true);
  assert(
    me.person === ctx.person &&
      ctx.role === (await membership(db, ctx.person, ctx.tenant, true)),
    "forbidden",
  );
  if (ctx.choice) {
    assert(me.session === ctx.choice.session, "environment_changed");
    await checkChoice(
      db,
      ctx.tenant,
      ctx.role as Role,
      me.session,
      ctx.choice,
      true,
    );
  }
}

export function managerSession() {
  const current = actorContext.getStore();
  assert(current, "unauthorized");
  assert(manager(current.role as Role), "forbidden");
  return current;
}

export async function confirmManager(password: string, factor?: string) {
  const { person, digest } = managerSession();
  await limit("security:" + person, 30);
  await identity.stepUp(digest, password, factor);
}
