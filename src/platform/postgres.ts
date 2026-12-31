import { Pool, type PoolClient } from "pg";
import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 12,
  connectionTimeoutMillis: 5000,
  statement_timeout: 10000,
});
export type DB = PoolClient;
export async function transaction<T>(fn: (db: DB) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const value = await fn(db);
    await db.query("COMMIT");
    return value;
  } catch (e) {
    await db.query("ROLLBACK");
    throw e;
  } finally {
    db.release();
  }
}
export async function lock(db: DB, key: string) {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [key]);
}
export async function migrate() {
  await transaction(async (db) => {
    await lock(db, "payrako-migrations");
    await db.query(
      "CREATE TABLE IF NOT EXISTS migrations(name text PRIMARY KEY, digest text NOT NULL)",
    );
    for (const name of readdirSync("migrations")
      .filter((n) => /^\d+\.sql$/.test(n))
      .sort()) {
      const sql = readFileSync("migrations/" + name, "utf8");
      const digest = createHash("sha256").update(sql).digest("hex");
      const old = (
        await db.query("SELECT digest FROM migrations WHERE name=$1", [name])
      ).rows[0];
      if (old) {
        if (digest !== old.digest) throw Error("Migration drift: " + name);
        continue;
      }
      await db.query(sql);
      await db.query("INSERT INTO migrations VALUES($1,$2)", [name, digest]);
    }
  });
}
