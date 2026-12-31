import type { DB } from "../../../platform/postgres";
import { assert } from "../../../shared-kernel/rules";
import type { Book, Filter } from "../application/service";
import { deadline, type Policy } from "../domain/case";

const unread = "c.state='open' AND c.alert_version>coalesce(s.version,0)";
const failed =
  "EXISTS(SELECT 1 FROM reconciliation_events e WHERE e.tenant=c.tenant AND e.case_id=c.id AND e.delivery='dead')";
const from =
  " FROM reconciliation_cases c LEFT JOIN reconciliation_seen s ON (s.tenant,s.case_id,s.person)=(c.tenant,c.id,$2::uuid)";
const columns = `SELECT c.id,c.version,c.kind,c.subject,c.evidence,c.state,c.severity,c.escalated,c.assignee,
 (SELECT name FROM people WHERE id=c.assignee) AS owner, to_json(c.opened_at) AS "openedAt",to_json(c.changed_at) AS "changedAt",to_json(c.wake_at) AS "wakeAt",
 (${unread}) AS unread,${failed} AS failed ${from} WHERE c.tenant=$1`;
const filters: Record<Filter["filter"], string> = {
  active: "c.state='open'",
  critical: "c.state='open' AND c.severity='critical'",
  mine: "c.state IN ('open','deferred') AND c.assignee=$2",
  unread,
  failed,
  accepted: "c.state='accepted'",
  resolved: "c.state='resolved'",
  deferred: "c.state='deferred'",
  all: "true",
};
const size = 20;
export function inbox(
  db: DB,
  tenant: string,
  actor: string | null,
  policy: Policy,
  paused: boolean,
  last: Date | null,
  scanError: boolean,
): Pick<Book, "summary" | "history" | "detail"> {
  const scope = [tenant, actor];
  async function summary() {
    const {
      rows: [counts],
    } = await db.query(
      `SELECT
    count(*) FILTER(WHERE c.state='open')::int AS active,
    count(*) FILTER(WHERE c.state='open' AND c.severity='critical')::int AS critical,
    count(*) FILTER(WHERE c.state='deferred')::int AS deferred,
    count(*) FILTER(WHERE ${unread})::int AS unread,
    count(*) FILTER(WHERE ${failed})::int AS failed
    ${from} WHERE c.tenant=$1 AND (c.state IN ('open','deferred') OR ${failed})`,
      scope,
    );
    const destination =
      (
        await db.query(
          "SELECT host,version FROM live_destinations WHERE tenant=$1 AND verified_at IS NOT NULL AND envelope IS NOT NULL",
          [tenant],
        )
      ).rows[0] ?? null;
    return {
      kind: "summary",
      counts,
      scanError,
      lastScan: last?.toISOString() ?? null,
      paused,
      policy,
      destination,
    };
  }
  return {
    summary,
    async history(q) {
      const { rows } = await db.query(
        `${columns} AND (${filters[q.filter]}) AND ($3::text IS NULL OR c.kind=$3)
   AND ($4::text IS NULL OR c.evidence->>'reference'=$4 OR c.id::text=$4 OR c.subject::text=$4)
   ORDER BY (c.state='open') DESC,(c.severity='critical') DESC,c.changed_at DESC,c.id LIMIT $5 OFFSET $6`,
        [...scope, q.kind ?? null, q.search ?? null, size + 1, q.page * size],
      );
      return {
        ...(await summary()),
        kind: "snapshot",
        cases: rows.slice(0, size),
        more: rows.length > size,
      };
    },
    async detail(id, page) {
      const {
        rows: [item],
      } = await db.query(columns + " AND c.id=$3", [...scope, id]);
      assert(item, "not_found");
      const { rows } = await db.query(
        `SELECT e.id,e.version,e.action,p.name AS actor,e.note,e.state,e.severity,e.issues,
      to_json(e.created_at) AS created,e.delivery,e.tries,e.replays,e.failure,e.response_code AS "responseCode"
      FROM reconciliation_events e LEFT JOIN people p ON p.id=e.actor
      WHERE e.tenant=$1 AND case_id=$2 ORDER BY e.version DESC LIMIT $3 OFFSET $4`,
        [tenant, id, size + 1, size * page],
      );
      return {
        kind: "detail",
        item,
        deadline:
          !item.escalated &&
          (item.state === "open" || item.state === "deferred")
            ? deadline(
                { openedAt: new Date(item.openedAt) },
                policy,
              ).toISOString()
            : null,
        events: rows.slice(0, size),
        more: rows.length > size,
      };
    },
  };
}
