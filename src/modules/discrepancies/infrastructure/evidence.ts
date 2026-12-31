import { createHash } from "node:crypto";
import type { DB } from "../../../platform/postgres";
import type { LoadedLine, Pair } from "../../settlements/public-api";
import {
  inspectOther,
  inspectPayout,
  type Fact,
  type Signal,
} from "../domain/findings";
import type { Kind, Policy, Observation } from "../domain/case";
import type { Book } from "../application/service";

export type SettlementRead = {
  payouts: (db: DB, tenant: string, ids: string[]) => Promise<Pair[]>;
  lines: (
    db: DB,
    tenant: string,
    ids: string[],
  ) => Promise<Map<string, LoadedLine[]>>;
};
type Projection = { from: string; active: string; fields: string };
const date = (column: string) => "to_char(" + column + ",'YYYY-MM-DD')";
const noAmount = "null::text AS currency,null::float8 AS amount";
// The projection selects candidate identities. Settlement domain rules determine the issues.
function projections(
  policy: Policy,
): Record<Exclude<Kind, "payout">, Projection> {
  return {
    refund: {
      from: "live_refunds a",
      active: `(
        (a.status IN ('accepted','succeeded') AND NOT EXISTS(SELECT 1 FROM settlement_refund_links l WHERE l.tenant=a.tenant AND l.refund_id=a.id))
        OR a.status IN ('unknown','pending')
        OR (a.credit_note_id IS NOT NULL AND a.status IN ('failed','reversed') AND NOT EXISTS(
          SELECT 1 FROM live_refunds x WHERE x.tenant=a.tenant AND x.credit_note_id=a.credit_note_id AND x.credit_attempt>a.credit_attempt))
      )`,
      fields: `a.reference,a.provider,a.currency,a.amount::float8 AS amount,to_json(a.created_at) AS date,a.status AS condition,a.status AS reason`,
    },
    credit: {
      from: "settlement_credits a",
      active: `NOT a.retired AND (a.source_changed ${policy.orphans ? "OR NOT EXISTS (SELECT 1 FROM settlement_pairs p WHERE p.tenant=a.tenant AND p.credit_id=a.id)" : ""})`,
      fields: `a.entry_id AS reference,null::text AS provider,a.currency,a.amount::float8 AS amount,${date("a.booked_on")} AS date,
     CASE WHEN a.source_changed THEN 'changed' ELSE 'unpaired' END AS condition,null::text AS reason`,
    },
    payment: {
      from: "live_collections a",
      active: `(a.status IN ('pending','unknown') ${policy.orphans ? "OR (a.status='confirmed' AND NOT EXISTS(SELECT 1 FROM settlement_items i WHERE i.tenant=a.tenant AND i.collection_id=a.id AND i.kind='payment' AND NOT i.retired))" : ""})`,
      fields: `a.order_id AS reference,a.provider,a.currency,a.amount::float8 AS amount,to_json(a.created_at) AS date,a.status AS condition,a.status AS reason`,
    },
    receipt: {
      from: "live_receipts a",
      active:
        "a.outcome IN ('unmatched','conflict','missing') AND a.reviewed_at IS NULL",
      fields: `coalesce((SELECT order_id FROM live_collections c WHERE c.tenant=a.tenant AND c.provider=a.provider AND c.id=a.collection_id),a.id::text) AS reference,
    a.provider,${noAmount},to_json(a.created_at) AS date,a.outcome AS condition,coalesce(a.discrepancy,a.outcome) AS reason`,
    },
    source: {
      // A pause or new credential is not proof of recovery. Keep the latest
      // terminal error until the connector completes a successful read.
      from: `statement_sources a LEFT JOIN LATERAL (
        SELECT r.code FROM statement_runs r
        WHERE r.tenant=a.tenant AND r.source_id=a.id AND r.outcome='attention'
          AND (a.last_success IS NULL OR r.finished_at>a.last_success)
        ORDER BY r.finished_at DESC,r.id DESC LIMIT 1
      ) failure ON true`,
      active:
        "a.state<>'removed' AND (a.state='attention' OR failure.code IS NOT NULL)",
      fields: `a.label AS reference,a.provider,${noAmount},to_json(a.created_at) AS date,coalesce(failure.code,a.last_error) AS reason,'attention' AS condition`,
    },
    delivery: {
      // Replaying a dead letter keeps its case open until the endpoint responds.
      from: `live_deliveries a LEFT JOIN reconciliation_cases prior
        ON prior.tenant=a.tenant AND prior.kind='delivery' AND prior.subject=a.id AND prior.state<>'resolved'`,
      active: `a.event<>'webhook.test' AND (a.state='dead' OR
        (a.replays>0 AND a.state IN ('queued','sending') AND prior.id IS NOT NULL))`,
      fields: `a.id::text AS reference,a.provider,${noAmount},to_json(a.created_at) AS date,
        CASE WHEN a.state='dead' THEN a.reason ELSE prior.evidence->>'reason' END AS reason,'failed' AS condition`,
    },
  };
}
export function evidence(
  db: DB,
  tenant: string,
  policy: Policy,
  now: Date,
  read: SettlementRead,
): Pick<Book, "next" | "sample"> {
  const sources = projections(policy);
  function observation(
    kind: Kind,
    { id, evidence, detail }: Signal,
  ): Observation {
    const fingerprint = createHash("sha256")
      .update(JSON.stringify([evidence, detail]))
      .digest("hex");
    return { kind, subject: id, evidence, fingerprint };
  }
  return {
    async next(kind, after) {
      const { from, active: condition } =
        kind === "payout"
          ? { from: "settlement_payouts a", active: "NOT a.retired" }
          : sources[kind];
      const active =
        kind === "refund" && !policy.watchRefunds ? "false" : condition;
      const size = kind === "payout" ? 20 : 50;
      // Include prior cases even after withdrawal, review, source disconnect or a late match.
      const { rows } = await db.query<{ id: string }>(
        `SELECT id FROM (
     (SELECT a.id FROM ${from} WHERE a.tenant=$1 AND a.id>$2 AND ${active} ORDER BY a.id LIMIT $4)
     UNION
     (SELECT subject AS id FROM reconciliation_cases WHERE tenant=$1 AND kind=$3 AND state<>'resolved' AND subject>$2 ORDER BY subject LIMIT $4)
    ) candidates ORDER BY id LIMIT $4`,
        [
          tenant,
          after ?? "00000000-0000-0000-0000-000000000000",
          kind,
          size + 1,
        ],
      );
      return {
        ids: rows.slice(0, size).map((r) => r.id),
        more: rows.length > size,
      };
    },
    async sample(kind, ids) {
      const signals: Signal[] = [];
      if (kind === "payout") {
        const pairs = await read.payouts(db, tenant, ids);
        const lines = await read.lines(db, tenant, ids);
        for (const pair of pairs) {
          const signal = inspectPayout(
            pair,
            lines.get(pair.id) ?? [],
            now,
            policy,
          );
          if (signal) signals.push(signal);
        }
      } else {
        const { from, active, fields } = sources[kind];
        const { rows } = await db.query<Fact>(
          `SELECT a.id,${fields} FROM ${from} WHERE a.tenant=$1 AND a.id=ANY($2::uuid[]) AND ${active}`,
          [tenant, ids],
        );
        for (const row of rows) {
          const signal = inspectOther(kind, row, now, policy);
          if (signal) signals.push(signal);
        }
      }
      return signals.map((s) => observation(kind, s));
    },
  };
}
