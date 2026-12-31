import { pool, type DB } from "../../../platform/postgres";
import { assert } from "../../../shared-kernel/rules";
import type { Identities } from "../application/ports";
import type { Person, SignedIn } from "../domain/person";
import { privateDigest } from "./secrets";
import { queueMail } from "./mail";

export async function limit(key: string, max: number, seconds = 900) {
  const result = await pool.query(
    `INSERT INTO identity_limits(bucket,until_at) VALUES($1,now()+$3*interval '1 second')
 ON CONFLICT(bucket) DO UPDATE SET attempts=CASE WHEN identity_limits.until_at<now() THEN 1 ELSE identity_limits.attempts+1 END,
 until_at=CASE WHEN identity_limits.until_at<now() THEN excluded.until_at ELSE identity_limits.until_at END
 WHERE identity_limits.attempts<$2 OR identity_limits.until_at<now() RETURNING attempts`,
    [privateDigest(key), max, seconds],
  );
  assert(result.rowCount, "rate_limit");
}
export const identityStore = (db: DB): Identities => ({
  async find(email, lock = false) {
    return (
      await db.query<Person>(
        "SELECT * FROM people WHERE email=$1" + (lock ? " FOR UPDATE" : ""),
        [email],
      )
    ).rows[0];
  },
  async create(email, name, hash) {
    const { rows } = await db.query<Person>(
      "INSERT INTO people(email,name,password_hash) VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING *",
      [email, name, hash],
    );
    assert(rows[0], "invalid_code");
    return rows[0];
  },
  async challenge(email, purpose, digest, code) {
    await db.query(
      `INSERT INTO challenges(email,purpose,digest) VALUES($1,$2,$3) ON CONFLICT(email,purpose) DO UPDATE
    SET digest=excluded.digest,expires_at=excluded.expires_at`,
      [email, purpose, digest],
    );
    await queueMail(db, email, purpose, code, 15);
  },
  async consume(email, purpose, digest) {
    const result = await db.query(
      "DELETE FROM challenges WHERE email=$1 AND purpose=$2 AND digest=$3 AND expires_at>now()",
      [email, purpose, digest],
    );
    assert(result.rowCount, "invalid_code");
    await db.query("DELETE FROM access_mail WHERE email=$1 AND purpose=$2", [
      email,
      purpose,
    ]);
  },
  async password(id, hash) {
    await db.query("UPDATE people SET password_hash=$2 WHERE id=$1", [
      id,
      hash,
    ]);
    await db.query(
      "DELETE FROM challenges WHERE email=(SELECT email FROM people WHERE id=$1)",
      [id],
    );
    await db.query(
      "DELETE FROM access_mail WHERE email=(SELECT email FROM people WHERE id=$1) AND purpose='reset'",
      [id],
    );
  },
  async rename(id, name) {
    await db.query("UPDATE people SET name=$2 WHERE id=$1", [id, name]);
  },
  async start(id, digest) {
    await db.query("INSERT INTO sessions(person,digest) VALUES($1,$2)", [
      id,
      digest,
    ]);
    await db.query(
      "DELETE FROM sessions WHERE id IN (SELECT id FROM sessions WHERE person=$1 ORDER BY created_at DESC OFFSET 12)",
      [id],
    );
  },
  async identify(digest, lock = false) {
    const { rows } = await db.query<SignedIn>(
      `SELECT p.name,p.email,p.id AS person,p.factor IS NOT NULL AS mfa,s.id AS session FROM sessions s
     JOIN people p ON p.id=s.person WHERE s.digest=$1 AND s.expires_at>now()` +
        (lock ? " FOR SHARE OF s" : ""),
      [digest],
    );
    assert(rows[0], "unauthorized");
    return rows[0];
  },
  async sessions(person) {
    return (
      await db.query(
        "SELECT id,created_at AS created,expires_at AS expires FROM sessions WHERE person=$1 AND expires_at>now() ORDER BY created_at DESC",
        [person],
      )
    ).rows;
  },
  async revoke(person, session, except) {
    const result = await db.query(
      "DELETE FROM sessions WHERE person=$1 AND ($2::uuid IS NULL OR id=$2) AND ($3::uuid IS NULL OR id<>$3)",
      [person, session, except],
    );
    assert(!session || result.rowCount, "not_found");
  },
  async pending(session, secret) {
    await db.query(
      "UPDATE sessions SET pending_factor=$2,pending_until=now()+interval '10 minutes' WHERE id=$1",
      [session, secret],
    );
  },
  async enrollment(session) {
    const { rows } = await db.query(
      "SELECT pending_factor FROM sessions WHERE id=$1 AND pending_until>now()",
      [session],
    );
    assert(rows[0]?.pending_factor, "setup_expired");
    return rows[0].pending_factor;
  },
  async factor(person, secret, step, recovery) {
    await db.query(
      "UPDATE people SET factor=$2,last_step=$3,recovery=$4 WHERE id=$1",
      [person, secret, step, recovery],
    );
  },
  async replaceCodes(id, codes) {
    await db.query("UPDATE people SET recovery=$2 WHERE id=$1", [id, codes]);
  },
  async used(id, proof) {
    if ("step" in proof)
      await db.query("UPDATE people SET last_step=$2 WHERE id=$1", [
        id,
        proof.step,
      ]);
    else
      await db.query(
        "UPDATE people SET recovery=array_remove(recovery,$2) WHERE id=$1",
        [id, proof.recovery],
      );
  },
  async log(id, action) {
    await db.query("INSERT INTO access_history(person,action) VALUES($1,$2)", [
      id,
      action,
    ]);
  },
});
