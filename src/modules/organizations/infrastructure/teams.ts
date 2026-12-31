import type { DB } from "../../../platform/postgres";
import { assert } from "../../../shared-kernel/rules";
import type { Teams, Team } from "../application/directory";
import { manager, allows, roles, canManage, type Role } from "../domain/access";

type Notify = (
  db: DB,
  email: string,
  purpose: string,
  body: string,
  minutes: number,
) => Promise<void>;
async function cancel(db: DB, org: string, id?: string, issuer?: string) {
  await db.query(
    `WITH removed AS (DELETE FROM invitations WHERE organization=$1 AND ($2::uuid IS NULL OR id=$2)
 AND ($3::uuid IS NULL OR issuer=$3) RETURNING id)
 DELETE FROM access_mail USING removed WHERE purpose='invite:'||removed.id::text`,
    [org, id, issuer],
  );
}
type Summary = Pick<Team, "id" | "name" | "archived" | "version">;
type Row = Summary & { role: Role; merchant: string | null };

// Load team records in batches. Contacts and invitations never leave PostgreSQL for a read-only member.
async function populate<T extends Summary & { merchant: string | null }>(
  db: DB,
  rows: T[],
  managed: string[],
) {
  const all = new Map(
    rows.map((row) => [
      row.id,
      { ...row, merchants: [], members: [], invitations: [] } as Team & T,
    ]),
  );
  if (!all.size) return all;
  const merchants = await db.query(
    "SELECT organization,tenant AS id,name,country,currency,paused FROM merchant_profiles WHERE organization=ANY($1::uuid[]) ORDER BY created_at,tenant",
    [[...all.keys()]],
  );
  for (const { organization, ...merchant } of merchants.rows) {
    const team = all.get(organization)!;
    if (!team.merchant || team.merchant === merchant.id)
      team.merchants.push(merchant as Team["merchants"][number]);
  }
  if (!managed.length) return all;
  const people = await db.query(
    `SELECT o.id AS organization,p.id,p.name,p.email,'owner' AS role,NULL AS merchant FROM people p JOIN organizations o ON p.id=o.owner_id WHERE o.id=ANY($1::uuid[])
 UNION ALL SELECT m.organization,p.id,p.name,p.email,m.role::text,m.merchant FROM memberships m JOIN people p ON m.person=p.id WHERE m.organization=ANY($1::uuid[])`,
    [managed],
  );
  for (const { organization, ...member } of people.rows)
    all.get(organization)!.members.push(member as Team["members"][number]);
  const pending = await db.query(
    "SELECT organization,id,email,role,merchant,issuer,expires_at AS expires FROM invitations WHERE organization=ANY($1::uuid[]) AND expires_at>now() ORDER BY expires_at",
    [managed],
  );
  for (const { organization, ...invite } of pending.rows)
    all
      .get(organization)!
      .invitations.push(invite as Team["invitations"][number]);
  return all;
}
async function load(db: DB, id: string): Promise<Team> {
  const {
    rows: [row],
  } = await db.query<Summary>(
    "SELECT id,name,version,archived FROM organizations WHERE id=$1 FOR UPDATE",
    [id],
  );
  assert(row, "forbidden");
  // Command handlers require the complete aggregate, even for accepting an invitation.
  const teams = await populate(db, [{ ...row, merchant: null }], [id]);
  return teams.get(id)!;
}
export const teamStore = (db: DB, notify: Notify): Teams => ({
  async create(owner, name) {
    return (
      await db.query(
        "INSERT INTO organizations(name,owner_id) VALUES($1,$2) RETURNING id",
        [name, owner],
      )
    ).rows[0].id;
  },
  load: (id) => load(db, id),
  async update(org, { name, owner, archived }) {
    await db.query(
      "UPDATE organizations SET version=version+1,name=coalesce($2,name),owner_id=coalesce($3,owner_id),archived=coalesce($4,archived) WHERE id=$1",
      [org, name, owner, archived],
    );
  },
  async invite(org, issuer, email, { role, merchant }) {
    await db.query(
      "DELETE FROM invitations WHERE organization=$1 AND email=$2 AND expires_at<=now()",
      [org, email],
    );
    const id = (
      await db.query(
        "INSERT INTO invitations(organization,email,role,merchant,issuer) VALUES($1,$2,$3,$4,$5) RETURNING id",
        [org, email, role, merchant, issuer],
      )
    ).rows[0].id;
    await notify(db, email, "invite:" + id, "invitation", 7 * 24 * 60);
    return id;
  },
  cancel: (org, id) => cancel(db, org, id),
  async assign(org, id, { role, merchant }) {
    await cancel(db, org, undefined, id);
    await db.query(
      `INSERT INTO memberships(organization,person,role,merchant) VALUES($1,$2,$3,$4)
    ON CONFLICT(organization,person) DO UPDATE SET role=excluded.role,merchant=excluded.merchant`,
      [org, id, role, merchant],
    );
  },
  async remove(org, id) {
    await cancel(db, org, undefined, id);
    await db.query(
      "DELETE FROM memberships WHERE organization=$1 AND person=$2",
      [org, id],
    );
  },
  async log(person, org, action, subject) {
    await db.query(
      "INSERT INTO access_history(person,organization,action,subject) VALUES($1,$2,$3,$4)",
      [person, org, action, subject],
    );
  },
});

// A snapshot is filtered before it crosses the read boundary. Only managers see the team.
export async function workspace(db: DB, person: string, email: string) {
  const { rows } = await db.query<Row>(
    `SELECT o.id,o.name,o.version,o.archived,
   CASE WHEN owner_id=$1 THEN 'owner' ELSE m.role::text END AS role,m.merchant
   FROM organizations o LEFT JOIN memberships m ON m.organization=o.id AND m.person=$1
   WHERE o.owner_id=$1 OR m.person IS NOT NULL ORDER BY o.created_at,o.id`,
    [person],
  );
  const managed = rows.filter((o) => manager(o.role)).map((o) => o.id);
  const all = await populate(db, rows, managed);
  const events = await db.query(
    `SELECT org.id AS organization,h.* FROM organizations org CROSS JOIN LATERAL
   (SELECT a.action,a.subject,a.happened_at AS at,p.name AS actor FROM access_history a JOIN people p ON a.person=p.id
   WHERE a.organization=org.id ORDER BY a.id DESC LIMIT 25) h WHERE org.id=ANY($1::uuid[])`,
    [managed],
  );
  const history = new Map<string, Record<string, unknown>[]>();
  for (const { organization, ...event } of events.rows) {
    const list = history.get(organization) ?? [];
    list.push(event);
    history.set(organization, list);
  }
  const organizations = Array.from(
    all.values(),
    ({ merchant: _, ...team }) => ({
      ...team,
      history: history.get(team.id) ?? [],
      permissions: {
        manage: allows(team.role, "configure"),
        operate: allows(team.role, "operate"),
        approve: allows(team.role, "approve"),
        grants: roles.filter((role) => canManage(team.role, role)),
      },
    }),
  );
  const invitations = (
    await db.query(
      `SELECT i.id,i.organization,i.role,i.expires_at AS expires,o.name,m.name AS merchant FROM invitations i
  JOIN organizations o ON i.organization=o.id LEFT JOIN merchant_profiles m ON i.merchant=m.tenant
  WHERE i.email=$1 AND i.expires_at>now() AND NOT o.archived ORDER BY i.expires_at`,
      [email],
    )
  ).rows;
  return { organizations, invitations };
}
export async function membership(
  db: DB,
  person: string,
  tenant: string,
  lock = false,
): Promise<Role> {
  const select = `SELECT o.owner_id,o.archived,o.id FROM organizations o JOIN merchant_profiles m ON o.id=m.organization WHERE m.tenant=$1`;
  const {
    rows: [org],
  } = await db.query(select + (lock ? " FOR SHARE OF o" : ""), [tenant]);
  assert(org && !org.archived, "forbidden");
  if (org.owner_id === person) return "owner";
  const {
    rows: [member],
  } = await db.query(
    "SELECT role FROM memberships WHERE organization=$1 AND person=$2 AND (merchant IS NULL OR merchant=$3)",
    [org.id, person, tenant],
  );
  assert(member, "forbidden");
  return member.role;
}
