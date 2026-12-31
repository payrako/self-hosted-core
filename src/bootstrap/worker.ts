import { onFailure, shutdown } from "../platform/telemetry";
import { pool } from "../platform/postgres";
import { checkConfig } from "../modules/identity/public-api";
import { catalog } from "../psp";
import { compareReport as compareLedger } from "../modules/reconciliation/infrastructure/postgres";
import { sandboxReceiver } from "../modules/webhooks/infrastructure/http";
import { setTimeout as sleep } from "node:timers/promises";
import { services } from "./wiring";

import {
  mailWorker,
  cleanAccess,
} from "../modules/identity/infrastructure/mail";
export async function work() {
  checkConfig();
  const jobs = services(undefined, sandboxReceiver(process.env.SINK_URL));
  const compareReport = () => compareLedger(catalog.simulations);
  const processNext = () => jobs.execution.processNext();
  const deliver = () => jobs.notifications.deliver();
  const tick = () => jobs.subscriptions.tick();
  const reconcile = () => jobs.reconciliation.reconcile();
  let running = true;
  for (const sig of ["SIGINT", "SIGTERM"])
    process.once(sig, () => {
      running = false;
    });
  async function loop(
    task: () => Promise<unknown>,
    pause: number,
    repeat = false,
  ) {
    while (running) {
      try {
        if ((await task()) && repeat) continue;
      } catch {
        onFailure(task.name);
        console.error(
          JSON.stringify({ event: "worker_error", task: task.name }),
        );
        await sleep(1000);
      }
      for (let ms = 0; running && ms < pause; ms += 1000)
        await sleep(Math.min(1000, pause - ms));
    }
  }
  const mail = mailWorker();
  await Promise.all([
    loop(cleanAccess, 60000),
    ...(mail ? [loop(mail, 3000, true)] : []),
    loop(processNext, 150, true),
    loop(deliver, 200, true),
    loop(tick, 1000),
    loop(reconcile, 3000),
    loop(compareReport, 30000),
  ]).finally(async () => {
    await pool.end();
    await shutdown();
  });
}
