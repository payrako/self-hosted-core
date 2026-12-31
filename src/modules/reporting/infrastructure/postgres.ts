import { pool } from "../../../platform/postgres";
import { Activity, Analytics } from "../../../transport/v1/schemas";
import {
  Reports,
  type HistoryQuery,
  type SeriesQuery,
  type DeliveryStatus,
} from "../application/queries";
import { view, type Operation } from "../../payments/public-api";

export class PostgresReports<Row extends { id: string }> extends Reports {
  constructor(private readonly decode: (row: Row) => Operation) {
    super();
  }
  async healthy() {
    await pool.query("SELECT 1 FROM operations LIMIT 1");
  }
  async summary(tenant: string, { days, currency }: SeriesQuery) {
    // UTC calendar days. Volumes are decimal integer strings; never mix currencies.
    const { rows } = await pool.query(
      `WITH calendar AS (
 SELECT (now() AT TIME ZONE 'UTC')::date - offset_days AS day
 FROM generate_series(0,$2::int*2-1) AS offset_days
 ), grouped AS (
 SELECT (o.created_at AT TIME ZONE 'UTC')::date AS day, count(*)::int AS count,
 count(*) FILTER (WHERE state='succeeded')::int AS success,
 SUM(o.amount) FILTER (WHERE state='succeeded') AS volume,
 a.provider
 FROM operations o
 LEFT JOIN attempts a ON a.operation=o.id AND a.tenant=o.tenant AND a.status='confirmed'
 WHERE o.tenant=$1 AND o.currency=$3 AND o.kind IN ('payment','capture','recurring','split')
 AND o.state IN ('succeeded','failed') AND o.created_at >=(SELECT min(day) FROM calendar) AT TIME ZONE 'UTC'
 GROUP BY 1,a.provider), daily AS (
 SELECT day, sum(count)::int AS count, sum(success)::int AS success, sum(volume) AS volume,
 coalesce(jsonb_object_agg(provider,count) FILTER(WHERE provider IS NOT NULL),'{}') AS providers
 FROM grouped GROUP BY day)
 SELECT to_char(c.day,'YYYY-MM-DD') date, coalesce(d.count,0) count,coalesce(success,0) success,
 coalesce(volume,0)::text volume,coalesce((d.providers->>'atlas')::int,0) atlas,coalesce((d.providers->>'boreal')::int,0) boreal,
 coalesce(d.providers,'{}') AS "byProvider"
 FROM calendar c LEFT JOIN daily d USING(day) ORDER BY c.day`,
      [tenant, Number(days), currency],
    );
    return Analytics.parse({ days: Number(days), currency, series: rows });
  }

  async list(tenant: string, q: HistoryQuery) {
    const { rows } = await pool.query<Row & { effective: string | null }>(
      `SELECT o.*, a.provider AS effective FROM operations o
 LEFT JOIN LATERAL (SELECT provider FROM attempts WHERE tenant=o.tenant AND operation=o.id AND status<>'not_sent' LIMIT 1) a ON true
 WHERE tenant=$1 AND ($2::uuid IS NULL OR (created_at,id)<(SELECT created_at,id FROM operations WHERE tenant=$1 AND id=$2))
 AND ($3::text IS NULL OR state=$3) AND ($4::text IS NULL OR currency=$4)
 AND ($5::text IS NULL OR id::text LIKE lower($5)||'%') AND ($6::text IS NULL OR a.provider=$6)
 AND ($7::int IS NULL OR created_at>=now()-$7*interval '1 day')
 AND ($8::text IS NULL OR kind=$8)
 ORDER BY created_at DESC,id DESC LIMIT $9`,
      [
        tenant,
        q.before,
        q.state,
        q.currency,
        q.search,
        q.provider,
        q.days,
        q.kind,
        q.limit + 1,
      ],
    );
    return {
      items: rows
        .slice(0, q.limit)
        .map((row) => ({ ...view(this.decode(row)), provider: row.effective })),
      next: rows.length > q.limit ? rows[q.limit - 1].id : null,
    };
  }

  async activity(tenant: string, status?: DeliveryStatus) {
    const deliveries = await pool.query(
      `
    SELECT id,operation,payload->>'type' AS type,status,tries,created_at AS created
    FROM events WHERE tenant=$1 AND status <> 'sample' AND ($2::text IS NULL OR status=$2)
    ORDER BY created_at DESC,id DESC LIMIT 30`,
      [tenant, status],
    );
    const reviews = await pool.query(
      `
    SELECT operation,reason,created_at AS created FROM reviews
    WHERE tenant=$1 ORDER BY created_at DESC,operation,reason LIMIT 30`,
      [tenant],
    );
    const serialize = (row: { created: Date }) => ({
      ...row,
      created: row.created.toISOString(),
    });
    return Activity.parse({
      deliveries: deliveries.rows.map(serialize),
      reviews: reviews.rows.map(serialize),
    });
  }

  async metrics(tenant: string) {
    return (
      await pool.query(
        `SELECT count(*) total,count(*) FILTER(WHERE state='unknown') uncertain,
 (SELECT count(*) FROM events WHERE tenant=$1 AND status='dead') dead,
 (SELECT count(*) FROM events WHERE tenant=$1 AND status='queued') backlog,
 (SELECT count(*) FROM reviews WHERE tenant=$1) reviews FROM operations WHERE tenant=$1`,
        [tenant],
      )
    ).rows[0];
  }
}
