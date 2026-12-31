import { assert } from "../../../shared-kernel/rules";
import type { UnitOfWork } from "../../../shared-kernel/unit-of-work";
import type { Profiles, Profile, Merchant } from "../../merchants/public-api";
import {
  manager,
  canManage,
  validateGrant,
  type Grant,
  type Role,
} from "../domain/access";
type Actor = { person: string; email: string };
type Member = {
  id: string;
  email: string;
  name: string;
  role: Role;
  merchant: string | null;
};
type Invitation = Grant & {
  id: string;
  email: string;
  issuer: string;
  expires: Date;
};
export type Team = {
  id: string;
  name: string;
  version: number;
  archived: boolean;
  members: Member[];
  merchants: Merchant[];
  invitations: Invitation[];
};
export type Change =
  | { action: "rename"; name: string }
  | { action: "archive"; archived: boolean }
  | { action: "merchant"; profile: Profile; id?: string }
  | { action: "pause"; id: string; paused: boolean }
  | { action: "invite"; email: string; grant: Grant }
  | { action: "revokeInvite" | "remove" | "transfer"; id: string }
  | { action: "role"; id: string; grant: Grant }
  | { action: "leave" };
export type OrganizationCommand =
  | { action: "create"; name: string; profile: Profile }
  | { action: "respond"; id: string; organization: string; accept: boolean }
  | ({ organization: string; version: number } & Change);
export interface Teams {
  create(owner: string, name: string): Promise<string>;
  load(id: string): Promise<Team>;
  update(
    id: string,
    change: { name?: string; owner?: string; archived?: boolean },
  ): Promise<void>;
  invite(
    org: string,
    issuer: string,
    email: string,
    grant: Grant,
  ): Promise<string>;
  cancel(org: string, id?: string): Promise<void>;
  assign(org: string, id: string, grant: Grant): Promise<void>;
  remove(org: string, id: string): Promise<void>;
  log(
    person: string,
    org: string,
    action: string,
    subject?: string,
  ): Promise<void>;
}
type Ports = {
  teams: Teams;
  profiles: Profiles;
  authorize: () => Promise<Actor>;
};
export class Directory {
  constructor(private readonly run: UnitOfWork<Ports>) {}
  change(input: OrganizationCommand) {
    return this.run(async ({ teams, profiles, authorize }) => {
      const actor = await authorize();
      if (input.action === "create") {
        const id = await teams.create(actor.person, input.name);
        const merchant = await profiles.create(id, input.profile);
        await teams.log(actor.person, id, "create", merchant);
        return { organization: id, merchant };
      }
      const org = input.organization;
      const team = await teams.load(org);
      const me = team.members.find((m) => m.id === actor.person);
      const finish = async (
        subject?: string,
        update: Parameters<Teams["update"]>[1] = {},
      ) => {
        await teams.update(org, update);
        await teams.log(actor.person, org, input.action, subject);
        return { organization: org };
      };
      if (input.action === "respond") {
        const invite = team.invitations.find(
          (i) => i.id === input.id && i.email === actor.email,
        );
        assert(invite && !team.archived && !me, "invitation_unavailable");
        const issuer = team.members.find((m) => m.id === invite.issuer);
        assert(
          issuer && canManage(issuer.role, invite.role),
          "invitation_unavailable",
        );
        if (input.accept) await teams.assign(org, actor.person, invite);
        await teams.cancel(org, input.id);
        return finish(input.accept ? "accepted" : "declined");
      }
      assert(me, "forbidden");
      assert(team.version === input.version, "stale_version");
      if (input.action === "leave") {
        assert(me.role !== "owner", "ownership_required");
        await teams.remove(org, actor.person);
        return finish(actor.person);
      }
      assert(manager(me.role), "forbidden");
      if (input.action === "archive") {
        assert(me.role === "owner", "forbidden");
        await profiles.archive(org, input.archived);
        if (input.archived) await teams.cancel(org);
        return finish(input.archived ? "archived" : "restored", {
          archived: input.archived,
        });
      }
      assert(!team.archived, "organization_archived");
      const merchants = team.merchants.map((m) => m.id);
      switch (input.action) {
        case "rename":
          return finish(undefined, { name: input.name });
        case "merchant": {
          if (input.id) {
            await profiles.edit(org, input.id, input.profile);
            return finish(input.id);
          }
          const merchant = await profiles.create(org, input.profile);
          return { ...(await finish(merchant)), merchant };
        }
        case "pause":
          await profiles.pause(org, input.id, input.paused);
          return finish(input.id);
        case "invite": {
          validateGrant(me.role, input.grant, merchants);
          assert(
            !team.members.some((m) => m.email === input.email) &&
              !team.invitations.some((i) => i.email === input.email),
            "already_invited",
          );
          return finish(
            await teams.invite(org, actor.person, input.email, input.grant),
          );
        }
        case "revokeInvite": {
          const target = team.invitations.find((i) => i.id === input.id);
          assert(target && canManage(me.role, target.role), "forbidden");
          await teams.cancel(org, input.id);
          return finish(input.id);
        }
        default: {
          const target = team.members.find((m) => m.id === input.id);
          assert(
            target &&
              target.id !== actor.person &&
              canManage(me.role, target.role),
            "forbidden",
          );
          if (input.action === "transfer") {
            assert(me.role === "owner" && target.role === "admin", "forbidden");
            await teams.remove(org, target.id);
            await teams.assign(org, actor.person, {
              role: "admin",
              merchant: null,
            });
            await teams.cancel(org);
            return finish(target.id, { owner: target.id });
          }
          if (input.action === "role") {
            validateGrant(me.role, input.grant, merchants);
            await teams.assign(org, target.id, input.grant);
          } else await teams.remove(org, target.id);
          return finish(target.id);
        }
      }
    });
  }
}
