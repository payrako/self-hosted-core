import { assert } from "../../../shared-kernel/rules";
import {
  checkChannel,
  resolveAttempt,
  type Mutation,
  type Query,
} from "../domain/channel";
import type { Queue, Registry, Session } from "./ports";

export class Notifications {
  constructor(
    private readonly session: Session,
    private readonly queue: Queue,
    private readonly registry: Registry,
  ) {}
  async execute(tenant: string, cmd: Query | Mutation) {
    const result = await this.session(
      tenant,
      cmd.action !== "summary" && cmd.action !== "history",
      async (store) => {
        if (cmd.action === "history" || cmd.action === "summary")
          return store.view(cmd);
        assert(!store.paused, "tenant_suspended");
        let subject = "id" in cmd ? cmd.id : tenant;
        if (cmd.action === "enroll") {
          const { address, settings, replace } = cmd;
          this.registry(address.medium, address.provider);
          const previous = replace
            ? await store.current(replace.id)
            : undefined;
          if (replace)
            assert(
              previous &&
                previous.version === replace.version &&
                previous.medium === address.medium,
              "stale_version",
            );
          subject = await store.enroll(address, settings, previous);
        } else if (cmd.action === "retry" || cmd.action === "dismiss")
          await store.review(cmd, cmd.action);
        else {
          const channel = await store.current(cmd.id);
          assert(channel, "not_found");
          checkChannel(channel, cmd, store.now);
          switch (cmd.action) {
            case "track":
            case "untrack":
              await store.track(
                channel,
                cmd.action === "track" ? cmd.hookSecret : undefined,
              );
              break;
            case "verify":
              if (!(await store.verify(channel, cmd.code))) return false;
              break;
            case "resend":
              await store.resend(channel);
              break;
            case "test":
              await store.test(channel);
              break;
            case "rules":
              await store.update(channel, cmd.action, cmd.settings);
              break;
            case "remove":
            case "pause":
            case "resume":
              await store.update(channel, cmd.action);
              break;
          }
        }
        await store.audit(cmd.action, subject);
        return { kind: "ok" };
      },
    );
    // A failed code attempt must commit before the controller returns an error.
    assert(result !== false, "notice_code");
    return result;
  }
  async deliver() {
    const job = await this.queue.claim();
    if (!job) return false;
    const sender = this.registry(job.medium, job.provider);
    const outcome = await sender.send(job).catch(() => "unknown" as const);
    await this.queue.finish(
      job,
      resolveAttempt(outcome, sender.safeRetry, job.tries),
    );
    return true;
  }
}
