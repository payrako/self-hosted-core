import { createHash } from "node:crypto";
import type { DB } from "../../../platform/postgres";
import { assert } from "../../../shared-kernel/rules";
import type { Store } from "../application/ports";
import type { Profile, Session } from "../domain/session";

const cols = `id,key_id AS "keyId",version,reference,amount,currency,created_at AS "createdAt",expires_at AS "expiresAt",cancelled_at AS "cancelledAt",payment_id AS "paymentId"`;
const hash = (key: string) => createHash("sha256").update(key).digest("hex");
type Context = Pick<
  Store,
  "now" | "paused" | "available" | "payments" | "returnUrl"
> & { actor: string | null; issuer?: string; tenant: string };
export function store(db: DB, ctx: Context): Store {
  const { tenant, actor, issuer, now } = ctx;
  async function audit(action: string, subject: string) {
    if (actor)
      await db.query(
        "INSERT INTO credential_events(tenant,actor,action,subject) VALUES($1,$2,$3,$4)",
        [tenant, actor, "live.checkout." + action, subject],
      );
  }
  return {
    ...ctx,
    async factor() {
      return !!(
        await db.query(
          "SELECT 1 FROM people WHERE id=$1 AND factor IS NOT NULL FOR SHARE",
          [actor],
        )
      ).rowCount;
    },
    async profile(version) {
      const {
        rows: [saved],
      } = await db.query<{ version: number; profile: Profile }>(
        "SELECT version,profile FROM checkout_profiles WHERE tenant=$1 AND ($2::int IS NULL OR version=$2) ORDER BY version DESC LIMIT 1",
        [tenant, version ?? null],
      );
      if (saved) return saved;
      assert(!version, "inconsistent_outcome");
      const {
        rows: [merchant],
      } = await db.query("SELECT name FROM merchant_profiles WHERE tenant=$1", [
        tenant,
      ]);
      return {
        version: 0,
        profile: {
          name:
            merchant.name
              .replace(/[^\p{L}\p{M}\p{N} '&.()_-]/gu, "")
              .slice(0, 48)
              .trim() || "Boutique",
          enabled: false,
          accent: "#96e465",
          methods: ["wave", "orange", "mtn", "moov", "djamo", "hosted"],
          theme: "light",
          locale: "fr",
          minutes: 15,
          logo: null,
        },
      };
    },
    async save(version, p) {
      await db.query(
        "INSERT INTO checkout_profiles(tenant,version,actor,profile) VALUES($1,$2,$3,$4)",
        [tenant, version, actor, p],
      );
      if (!p.enabled)
        await db.query(
          "UPDATE checkout_sessions SET cancelled_at=$2 WHERE tenant=$1 AND payment_id IS NULL AND cancelled_at IS NULL AND expires_at>$2",
          [tenant, now],
        );
      await audit("publish", String(version));
    },
    async prior(key) {
      return (
        await db.query<Session>(
          `SELECT ${cols} FROM checkout_sessions WHERE tenant=$1 AND request_hash=$2`,
          [tenant, hash(key)],
        )
      ).rows[0];
    },
    async add(key, o, version, minutes) {
      // Caller holds the same merchant transaction lock as interactive and API reservations.
      const open = await db.query(
        "SELECT 1 FROM checkout_sessions WHERE tenant=$1 AND payment_id IS NULL AND cancelled_at IS NULL AND expires_at>$2 LIMIT 1 OFFSET 99",
        [tenant, now],
      );
      assert(!open.rowCount, "quota_exhausted");
      const {
        rows: [row],
      } = await db.query<Session>(
        `INSERT INTO checkout_sessions(tenant,key_id,version,request_hash,reference,amount,currency,created_at,expires_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$8::timestamptz+($9 * interval '1 minute')) RETURNING ${cols}`,
        [
          tenant,
          issuer,
          version,
          hash(key),
          o.reference,
          o.amount,
          o.currency,
          now,
          minutes,
        ],
      );
      return row;
    },
    async find(id) {
      const {
        rows: [row],
      } = await db.query<Session>(
        `SELECT ${cols} FROM checkout_sessions WHERE tenant=$1 AND id=$2`,
        [tenant, id],
      );
      assert(row, "not_found");
      return row;
    },
    async page(q) {
      return (
        await db.query<Session>(
          `SELECT ${cols} FROM checkout_sessions WHERE tenant=$1 AND ($2::text IS NULL OR reference=$2)
    AND ($3::uuid IS NULL OR (created_at,id)<(SELECT created_at,id FROM checkout_sessions WHERE tenant=$1 AND id=$3))
    ORDER BY created_at DESC,id DESC LIMIT $4`,
          [tenant, q.reference ?? null, q.after ?? null, q.limit],
        )
      ).rows;
    },
    async cancel(id) {
      await db.query(
        "UPDATE checkout_sessions SET cancelled_at=$3 WHERE tenant=$1 AND id=$2 AND payment_id IS NULL AND cancelled_at IS NULL",
        [tenant, id, now],
      );
      await audit("cancel", id);
    },
    async attach(id, payment) {
      const updated = await db.query(
        "UPDATE checkout_sessions SET payment_id=$3,submitted_at=clock_timestamp() WHERE tenant=$1 AND id=$2 AND payment_id IS NULL AND cancelled_at IS NULL AND expires_at>clock_timestamp()",
        [tenant, id, payment],
      );
      assert(updated.rowCount, "link_unavailable");
    },
  };
}
export async function issuer(db: DB, id: string) {
  const {
    rows: [row],
  } = await db.query<{
    tenant: string;
    keyId: string;
    digest: string;
    scopes: string[];
  }>(
    `SELECT s.tenant,k.id AS "keyId", k.digest,k.scopes FROM checkout_sessions s JOIN live_api_keys k ON (k.tenant,k.id)=(s.tenant,s.key_id)
  WHERE s.id=$1 AND s.cancelled_at IS NULL AND s.expires_at>clock_timestamp()`,
    [id],
  );
  assert(row && row.scopes.includes("payments"), "link_unavailable");
  return row;
}
