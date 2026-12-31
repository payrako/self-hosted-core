import { randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { assert } from "../../../shared-kernel/rules";
import type { DB } from "../../../platform/postgres";
import type { Envelope, Material, Sealer } from "../../credentials/public-api";
import { noticeContext } from "../public-api";
import { mask, type Channel, type Rules } from "../domain/channel";
import type { Store } from "../application/ports";
import { validateSecret } from "../domain/delivery";
import { stopTracking } from "./receipts";
import { issues, retryable, view } from "./inbox";

export const newCode = () => randomInt(100000, 1000000).toString();
type RecordRow = Channel & { envelope: Envelope; keyVersion: number };
export async function store(
  db: DB,
  tenant: string,
  actor: string,
  paused: boolean,
  vault: Sealer,
  code: () => string,
  origin: string,
): Promise<Store> {
  const now: Date = (await db.query("SELECT clock_timestamp() AS now")).rows[0]
    .now;
  async function rows(id?: string) {
    return (
      await db.query<RecordRow>(
        `SELECT id,version,medium,provider,priority,locale,topics,daily_limit AS "dailyLimit",
 tracking_version AS "trackingVersion", tracking_epoch IS NOT NULL AS tracking,
 state,expires_at AS "expiresAt",attempts,key_version AS "keyVersion",envelope FROM notice_channels
 WHERE tenant=$1 AND state<>'removed' AND ($2::uuid IS NULL OR id=$2) ORDER BY id FOR UPDATE`,
        [tenant, id ?? null],
      )
    ).rows;
  }
  function open(row: RecordRow) {
    return vault.open(
      noticeContext(tenant, row.id, row.provider, row.keyVersion),
      row.envelope,
    );
  }
  async function invalidate(id: string) {
    await db.query(
      `UPDATE notice_jobs SET state=CASE WHEN state='sending' THEN 'uncertain' WHEN state='queued' THEN 'cancelled' ELSE state END,
 failure=CASE WHEN state='sending' THEN 'unknown' ELSE failure END,
 acknowledged=purpose='verification', due_at=NULL,updated_at=clock_timestamp() WHERE tenant=$1 AND channel_id=$2 AND
 (state IN ('queued','sending') OR (purpose='verification' AND state IN ('failed','uncertain') AND NOT acknowledged))`,
      [tenant, id],
    );
  }
  async function enqueue(id: string, purpose: "verification" | "test") {
    // Serialize the manual send budget under the manager transaction's merchant lock.
    const recent = (
      await db.query(
        `SELECT count(*)::int AS total, count(*) FILTER(WHERE channel_id=$2 AND purpose=$3 AND created_at>now()-interval '60 seconds')::int AS repeated
 FROM notice_jobs WHERE tenant=$1 AND purpose<>'case' AND created_at>now()-interval '10 minutes'`,
        [tenant, id, purpose],
      )
    ).rows[0];
    assert(recent.total < 10 && !recent.repeated, "notice_rate");
    await db.query(
      `INSERT INTO notice_jobs(tenant,channel_id,version,key_version,provider,medium,purpose)
 SELECT tenant,id,version,key_version,provider,medium,$3 FROM notice_channels WHERE tenant=$1 AND id=$2`,
      [tenant, id, purpose],
    );
  }
  async function savePending(
    id: string,
    version: number,
    medium: Channel["medium"],
    provider: Channel["provider"],
    data: Material,
    rules: Rules,
  ) {
    if (version > 1) await stopTracking(db, tenant, id);
    const envelope = vault.seal(noticeContext(tenant, id, provider, version), {
      ...data,
      code: code(),
    });
    await db.query(
      `INSERT INTO notice_channels(tenant,id,version,key_version,medium,provider,envelope,state,recipient_hint,sender_hint,locale,priority,topics,daily_limit,expires_at)
 VALUES($1,$2,$3,$3,$4,$5,$6,'pending',$7,$8,$9,$10,$11,$12,clock_timestamp()+interval '10 minutes')
 ON CONFLICT(tenant,id) DO UPDATE SET version=excluded.version,key_version=excluded.key_version,provider=excluded.provider,envelope=excluded.envelope,
 tracking_version=notice_channels.tracking_version+1,tracking_epoch=NULL,last_report_at=NULL,
 state='pending',recipient_hint=excluded.recipient_hint,sender_hint=excluded.sender_hint,locale=excluded.locale,priority=excluded.priority,topics=excluded.topics,
 daily_limit=excluded.daily_limit,expires_at=excluded.expires_at,attempts=0,verified_at=NULL,changed_at=clock_timestamp()`,
      [
        tenant,
        id,
        version,
        medium,
        provider,
        envelope,
        mask(data.recipient),
        data.sender ? mask(data.sender) : "",
        rules.locale,
        rules.priority,
        rules.topics,
        rules.dailyLimit,
      ],
    );
    await invalidate(id);
    await enqueue(id, "verification");
  }
  return {
    paused,
    now,
    view: (q) => view(db, tenant, paused, q, origin),
    async current(id) {
      return (await rows(id))[0];
    },
    async enroll(
      { medium, provider, sender, secret, recipient, account, keyId },
      rules,
      old,
    ) {
      const all = await rows();
      assert(old || all.length < 12, "notice_limit");
      const to = recipient.toLowerCase();
      for (const row of all) {
        if (row.medium === medium && row.id !== old?.id)
          assert(open(row).recipient.toLowerCase() !== to, "notice_duplicate");
      }
      const id = old?.id ?? randomUUID();
      await savePending(
        id,
        (old?.version ?? 0) + 1,
        medium,
        provider,
        {
          sender,
          secret,
          recipient,
          ...(account && keyId ? { account, keyId } : {}),
        },
        rules,
      );
      return id;
    },
    async resend(c) {
      const [row] = await rows(c.id);
      await savePending(
        c.id,
        c.version + 1,
        c.medium,
        c.provider,
        open(row),
        c,
      );
    },
    async verify(c, value) {
      const [row] = await rows(c.id);
      const { code: expected, ...data } = open(row);
      if (
        !expected ||
        !timingSafeEqual(Buffer.from(expected), Buffer.from(value))
      ) {
        await db.query(
          "UPDATE notice_channels SET attempts=attempts+1 WHERE tenant=$1 AND id=$2",
          [tenant, c.id],
        );
        return false;
      }
      const next = vault.seal(
        noticeContext(tenant, c.id, c.provider, row.keyVersion),
        data,
      );
      await db.query(
        `UPDATE notice_channels SET version=version+1,state='active',envelope=$3,expires_at=NULL,verified_at=clock_timestamp(),changed_at=clock_timestamp(),attempts=0
 WHERE tenant=$1 AND id=$2`,
        [tenant, c.id, next],
      );
      await invalidate(c.id);
      return true;
    },
    async update(c, action, rules) {
      const state =
        action === "remove"
          ? "removed"
          : action === "pause"
            ? "paused"
            : action === "resume"
              ? "active"
              : c.state;
      if (action === "remove") await stopTracking(db, tenant, c.id);
      const prefs = rules ?? c;
      await db.query(
        `UPDATE notice_channels SET state=$3,version=version+1,changed_at=clock_timestamp(),priority=$4,locale=$5,topics=$6,daily_limit=$7,
 tracking_epoch=CASE WHEN $3<>'removed' THEN tracking_epoch END,
 last_report_at=CASE WHEN $3<>'removed' THEN last_report_at END,
 envelope=CASE WHEN $3<>'removed' THEN envelope END,verified_at=CASE WHEN $3<>'removed' THEN verified_at END,
 expires_at=NULL,recipient_hint=CASE WHEN $3<>'removed' THEN recipient_hint END,sender_hint=CASE WHEN $3<>'removed' THEN sender_hint END
 WHERE tenant=$1 AND id=$2`,
        [
          tenant,
          c.id,
          state,
          prefs.priority,
          prefs.locale,
          prefs.topics,
          prefs.dailyLimit,
        ],
      );
      await invalidate(c.id);
    },
    async track(c, secret) {
      const [row] = await rows(c.id);
      const material = open(row);
      if (secret) {
        validateSecret(c.provider, secret, origin);
        assert(secret !== material.secret, "notice_secret");
      } else await stopTracking(db, tenant, c.id);
      const { hookSecret: previous, ...credentials } = material;
      const envelope = vault.seal(
        noticeContext(tenant, c.id, c.provider, row.keyVersion),
        secret ? { ...credentials, hookSecret: secret } : credentials,
      );
      await db.query(
        `UPDATE notice_channels SET envelope=$3,tracking_version=tracking_version+1,
         tracking_epoch=CASE WHEN $4 THEN coalesce(tracking_epoch,tracking_version+1) END,
         last_report_at=NULL,changed_at=clock_timestamp()
         WHERE tenant=$1 AND id=$2`,
        [tenant, c.id, envelope, !!secret],
      );
    },
    async test(c) {
      await enqueue(c.id, "test");
    },
    async review({ id, version }, action) {
      const retry = action === "retry";
      const result = await db.query(
        `UPDATE notice_jobs j SET updated_at=clock_timestamp(),
 ${retry ? "state='queued',tries=0,replays=replays+1,due_at=clock_timestamp(),failure=NULL" : "acknowledged=true"}
 FROM notice_channels c WHERE j.tenant=$1 AND j.id=$2 AND j.replays=$3 AND c.id=j.channel_id AND c.tenant=j.tenant
 AND (${retry ? retryable : issues})`,
        [tenant, id, version],
      );
      assert(result.rowCount, "stale_version");
    },
    async audit(action, subject) {
      await db.query(
        `INSERT INTO access_history(person,organization,action,subject)
 SELECT $1,organization,$3,$4 FROM merchant_profiles WHERE tenant=$2`,
        [actor, tenant, "notice." + action, subject],
      );
    },
  };
}
