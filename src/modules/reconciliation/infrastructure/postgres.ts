import { pool, type DB } from "../../../platform/postgres";
// Compare independent writes. Only create cases, never repair a balance by sending money.
export async function compareReport(simulations: readonly string[]) {
  await pool.query(
    `INSERT INTO reviews(tenant,operation,reason)
 SELECT o.tenant,o.id,CASE WHEN s.id IS NULL THEN 'missing_effect'
 WHEN s.amount<>o.amount OR s.currency<>o.currency OR s.provider<>a.provider THEN 'mismatch'
 ELSE 'unexpected_effect' END
 FROM operations o LEFT JOIN simulator_effects s ON s.operation=o.id AND s.tenant=o.tenant
 LEFT JOIN attempts a ON a.operation=o.id AND a.id=s.id AND a.tenant=o.tenant
 WHERE (s.id IS NOT NULL OR NOT EXISTS (SELECT 1 FROM attempts t WHERE t.tenant=o.tenant
 AND t.operation=o.id AND t.status<>'not_sent' AND NOT(t.provider=ANY($1::text[]))))
 AND ((o.state IN ('succeeded','captured','authorized','canceled','returned') AND
 (s.id IS NULL OR s.amount<>o.amount OR s.currency<>o.currency OR a.status IS DISTINCT FROM 'confirmed' OR s.provider<>a.provider))
 OR (o.state='failed' AND s.id IS NOT NULL))
 ON CONFLICT DO NOTHING`,
    [simulations],
  );
}

export const reviewFor =
  (db: DB) => async (tenant: string, operation: string, reason: string) => {
    await db.query(
      "INSERT INTO reviews(tenant,operation,reason) VALUES($1,$2,$3) ON CONFLICT DO NOTHING",
      [tenant, operation, reason],
    );
  };
