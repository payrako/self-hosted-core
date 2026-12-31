// Explicit sandbox-only history. No external PSP or webhook sends.
import { transaction, lock } from "../platform/postgres";
import { assert } from "../shared-kernel/rules";
import { move, settle, submit } from "../modules/payments/public-api";
import { submission } from "../transport/v1/commands";
import { bind } from "./wiring";
import { randomUUID } from "node:crypto";
export async function historical() {
  assert(
    process.env.PAYRAKO_ENV === "sandbox" && process.argv[2] === "--demo",
    "demo_only",
  );
  let seed = 42;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  return transaction(async (db) => {
    await lock(db, "sandbox-sample");
    const ports = bind(db);
    if (
      (
        await db.query(
          "SELECT 1 FROM operations WHERE tenant='demo' AND request_key LIKE 'fixture:%' LIMIT 1",
        )
      ).rowCount
    )
      return 0;
    let count = 0;
    for (let i = 59; i >= 0; i--) {
      const size = Math.round(
        12 + (59 - i) * 0.32 + 6 * Math.sin(i * 1.4) + random() * 15,
      );
      for (let j = 0; j < size; j++) {
        const provider = random() < 0.63 ? "atlas" : "boreal";
        const ok = random() < (i > 29 ? 0.915 : 0.964);
        const when = new Date();
        when.setUTCDate(when.getUTCDate() - i);
        if (i)
          when.setUTCHours(
            Math.floor(24 * random()),
            Math.floor(random() * 60),
            j,
          );
        else when.setTime(when.getTime() - 60000 * (j + 2));
        const op = await submit(
          ports,
          "demo",
          "fixture:" + i + ":" + j,
          submission({
            kind: "payment",
            currency: "EUR",
            amount: Math.round(1200 + random() * 28900),
            boundTo: provider,
            scenario: ok ? "normal" : "decline",
          }),
        );
        const current = await move(ports, op, "processing");
        const id = randomUUID();
        await db.query(
          "INSERT INTO attempts(id,tenant,operation,provider,status,reference,created_at) VALUES($1,'demo',$2,$3,$4,$5,$6)",
          [id, op.id, provider, ok ? "confirmed" : "declined", id, when],
        );
        if (ok)
          await db.query(
            "INSERT INTO simulator_effects VALUES($1,'demo',$2,$3,$4,'EUR',$5)",
            [id, op.id, provider, op.amount, when],
          );
        await settle(ports, current, ok);
        await db.query(
          "UPDATE operations SET created_at=$1,updated_at=$1 WHERE id=$2",
          [when, op.id],
        );
        await db.query(
          "UPDATE events SET created_at=$1,status='sample' WHERE operation=$2",
          [when, op.id],
        );
        count++;
      }
    }
    await db.query(
      "UPDATE usage_daily SET commands=commands-$1 WHERE tenant='demo' AND day=(now() AT TIME ZONE 'UTC')::date",
      [count],
    );
    return count;
  });
}
