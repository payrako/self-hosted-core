import { assert } from "../../../shared-kernel/rules";
import type { DB } from "../../../platform/postgres";
import { announcement, notify, type Ticket, type Policy } from "../domain/case";
import type { Book, Cursors } from "../application/service";
import { inbox } from "./inbox";
import { evidence, type SettlementRead } from "./evidence";

type Watch = Policy & {
  last: Date | null;
  failed: boolean;
  cursors: Cursors;
  now: Date;
};
const select = `SELECT id,subject,kind,state,severity,assignee,version,alert_version AS "alertVersion",fingerprint,evidence,
 opened_at AS "openedAt",wake_at AS "wakeAt",escalated FROM reconciliation_cases WHERE tenant=$1 AND `;

export type Publish = (
  db: DB,
  tenant: string,
  event: {
    eventId: string;
    topic: NonNullable<ReturnType<typeof announcement>>;
    severity: Ticket["severity"];
  },
) => Promise<void>;
export async function book(
  db: DB,
  tenant: string,
  actor: string | null,
  paused: boolean,
  read: SettlementRead & { publish: Publish },
  write: boolean,
): Promise<Book> {
  const {
    rows: [row],
  } = await db.query<Watch>(
    `SELECT version,grace_hours AS "graceHours",escalation_hours AS "escalationHours",orphans,watch_refunds AS "watchRefunds",alerts,
   destination_version AS "destinationVersion",last_scan AS last,failed,cursors,clock_timestamp() AS now
   FROM reconciliation_watch WHERE tenant=$1` + (write ? " FOR UPDATE" : ""),
    [tenant],
  );
  // A bell poll should not activate a worker or acquire locks for an idle merchant.
  assert(row || !write, "not_found");
  const watch: Watch = row ?? {
    last: null,
    failed: false,
    cursors: {},
    now: new Date(),
    version: 0,
    graceHours: 72,
    escalationHours: 24,
    orphans: false,
    alerts: "off",
    destinationVersion: null,
  };
  const { last, cursors, failed, now, ...policy } = watch;
  if (!policy.watchRefunds) delete policy.watchRefunds;
  async function audit(action: string, id: string) {
    await db.query(
      `INSERT INTO access_history(person,organization,action,subject)
      SELECT $1,organization,$3,$4 FROM merchant_profiles WHERE tenant=$2`,
      [actor, tenant, "case." + action, id],
    );
  }
  async function mark(id: string, version: number) {
    const saved = await db.query(
      `INSERT INTO reconciliation_seen(tenant,case_id,person,version)
    SELECT tenant,id,$3,version FROM reconciliation_cases WHERE tenant=$1 AND id=$2 AND version=$4
    ON CONFLICT(tenant,case_id,person) DO UPDATE SET version=excluded.version`,
      [tenant, id, actor, version],
    );
    assert(saved.rowCount, "stale_version");
  }
  return {
    policy,
    now,
    cursors,
    actor,
    paused,
    ...inbox(db, tenant, actor, policy, paused, last, failed),
    ...evidence(db, tenant, policy, now, read),
    seen: mark,
    async find(id) {
      return (await db.query<Ticket>(select + "id=$2", [tenant, id])).rows[0];
    },
    async current(kind, ids) {
      return (
        await db.query<Ticket>(select + "kind=$2 AND subject=ANY($3::uuid[])", [
          tenant,
          kind,
          ids,
        ])
      ).rows;
    },
    async save(change, note) {
      const { ticket: c, event } = change;
      const target = notify(policy, change) ? policy.destinationVersion : null;
      const saved = await db.query(
        `WITH saved AS (
     INSERT INTO reconciliation_cases AS old(tenant,id,kind,subject,evidence,fingerprint,state,severity,assignee,version,alert_version,opened_at,changed_at,wake_at,escalated)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
     ON CONFLICT(tenant,id) DO UPDATE SET evidence=excluded.evidence,fingerprint=excluded.fingerprint,state=excluded.state,
      severity=excluded.severity,assignee=excluded.assignee,version=excluded.version,alert_version=excluded.alert_version,
      opened_at=excluded.opened_at,changed_at=excluded.changed_at,wake_at=excluded.wake_at,escalated=excluded.escalated
     WHERE old.version+1=excluded.version RETURNING tenant,id,version,state,severity)
    INSERT INTO reconciliation_events(tenant,case_id,version,state,severity,action,actor,note,issues,destination_version,delivery,due_at)
     SELECT s.tenant,s.id,s.version,s.state,s.severity,$16,$17,$18,$19,d.version,
       CASE WHEN d.version IS NOT NULL THEN 'queued' END,CASE WHEN d.version IS NOT NULL THEN clock_timestamp() END
     FROM saved s LEFT JOIN live_destinations d ON d.tenant=s.tenant AND d.version=$20 AND d.verified_at IS NOT NULL RETURNING id`,
        [
          tenant,
          c.id,
          c.kind,
          c.subject,
          c.evidence,
          c.fingerprint,
          c.state,
          c.severity,
          c.assignee,
          c.version,
          c.alertVersion,
          c.openedAt,
          now,
          c.wakeAt,
          c.escalated,
          event,
          note ? actor : null,
          note ?? null,
          c.evidence.issues,
          target,
        ],
      );
      assert(saved.rowCount, "stale_version");
      const topic = announcement(event);
      if (topic)
        await read.publish(db, tenant, {
          eventId: saved.rows[0].id,
          topic,
          severity: c.severity,
        });
      if (note) {
        await mark(c.id, c.version);
        await audit(event, c.id);
      }
    },
    async checkpoint(next) {
      await db.query(
        `UPDATE reconciliation_watch SET cursors=$2,last_scan=clock_timestamp(),failed=false,
     due_at=clock_timestamp()+$3::int*interval '1 second' WHERE tenant=$1`,
        [tenant, next, Object.keys(next).length ? 2 : 30],
      );
    },
    async configure(p) {
      if (p.destinationVersion !== null)
        assert(
          (
            await db.query(
              "SELECT 1 FROM live_destinations WHERE tenant=$1 AND version=$2 AND verified_at IS NOT NULL AND envelope IS NOT NULL FOR SHARE",
              [tenant, p.destinationVersion],
            )
          ).rowCount,
          "case_destination",
        );
      await db.query(
        `UPDATE reconciliation_watch SET version=version+1,grace_hours=$2,escalation_hours=$3,orphans=$4,alerts=$5,
    destination_version=$6,watch_refunds=coalesce($7,watch_refunds),due_at=clock_timestamp(),cursors='{}' WHERE tenant=$1`,
        [
          tenant,
          p.graceHours,
          p.escalationHours,
          p.orphans,
          p.alerts,
          p.destinationVersion,
          p.watchRefunds,
        ],
      );
      await db.query(
        `UPDATE reconciliation_events SET delivery='cancelled',due_at=NULL WHERE tenant=$1 AND delivery IN ('queued','sending','dead')
      AND (destination_version IS DISTINCT FROM $2 OR ($3='critical' AND severity<>'critical'))`,
        [tenant, p.destinationVersion, p.alerts],
      );
      await audit("configure", tenant);
    },
    async retry(id, version) {
      const result = await db.query(
        `UPDATE reconciliation_events e SET delivery='queued',due_at=clock_timestamp(),tries=0,
      replays=replays+1,failure=NULL,response_code=NULL FROM live_destinations d
     WHERE e.tenant=$1 AND e.id=$2 AND e.replays=$3 AND e.delivery='dead' AND d.tenant=e.tenant AND d.verified_at IS NOT NULL
      AND d.version=e.destination_version AND d.version=$4 RETURNING e.case_id`,
        [tenant, id, version, policy.destinationVersion],
      );
      assert(result.rowCount, "stale_version");
      await audit("retry", result.rows[0].case_id);
    },
  };
}
