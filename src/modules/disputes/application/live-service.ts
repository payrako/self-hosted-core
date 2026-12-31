import { assert, isRequestKey } from "../../../shared-kernel/rules";
import { summary, verifyDecision, allowed } from "../domain/live";
import type {
  DefenseOptions,
  DisputeResult,
} from "../../connectors/public-api";
import type {
  Ports,
  Access,
  Filter,
  Store,
  Preferences,
  Reply,
  Identity,
} from "./live-ports";
const admin = { kind: "admin" } as const;
async function list(tx: Store, q: Filter) {
  const rows = await tx.list(q);
  const data = rows.slice(0, q.limit).map(summary);
  return {
    data,
    nextCursor: rows.length > q.limit ? data[data.length - 1].id : null,
  };
}
export class LiveDisputes {
  constructor(private readonly ports: Ports) {}
  async grant(key: string): Promise<Access> {
    return {
      kind: "key",
      grant: await this.ports.authenticate(key, "disputes"),
    };
  }
  panel(q: Filter) {
    return this.ports.run(admin, async (tx) => ({
      environment: "live" as const,
      available: tx.available,
      paused: tx.paused,
      mfa: await tx.mfa(),
      ...(await tx.settings()),
      ...(await tx.overview()),
      ...(await list(tx, q)),
    }));
  }
  configure(c: Preferences) {
    return this.ports.run(admin, async (tx) => {
      assert(await tx.mfa(), "mfa_setup_required");
      if (c.enabled) assert(tx.available && !tx.paused, "dispute_disabled");
      const s = await tx.settings();
      assert(
        c.version === s.version &&
          s.destinationVersion === c.destinationVersion,
        "stale_version",
      );
      assert(!c.subscribe || !!s.destinationVersion, "invalid_request");
      await tx.configure(c);
    });
  }
  list(access: Access, q: Filter) {
    return this.ports.run(access, (tx) => list(tx, q));
  }
  detail(access: Access, id: string) {
    return this.ports.run(access, async (tx) => ({
      ...summary(await tx.get(id)),
      history: await tx.history(id),
    }));
  }
  private async plan(access: Access, tx: Store, id: string, revision?: number) {
    const settings = await tx.settings();
    assert(tx.available && settings.enabled && !tx.paused, "dispute_disabled");
    if (access.kind === "admin") assert(await tx.mfa(), "mfa_setup_required");
    const row = await tx.get(id);
    if (revision !== undefined)
      assert(row.revision === revision, "stale_version");
    allowed(row, tx.now);
    const gateway = this.ports.gateway(row.provider);
    assert(gateway, "dispute_unsupported");
    return { row, gateway, account: await tx.account(row), settings };
  }
  private async inspect(plan: Awaited<ReturnType<LiveDisputes["plan"]>>) {
    const { account, row, gateway } = plan;
    const reading = await gateway
      .read?.(account.keys, row)
      .catch(() => undefined);
    if (gateway.read)
      assert(
        reading &&
          reading.paymentId === row.paymentId &&
          reading.status === row.status &&
          reading.reason === row.reason &&
          reading.dueAt?.getTime() === row.dueAt?.getTime(),
        "dispute_unverified",
      );
    const options = await gateway
      .options(account.keys, row, row.status, reading)
      .catch(() => undefined);
    assert(options, "dispute_unverified");
    return { options, reading };
  }
  private async recheck(
    access: Access,
    tx: Store,
    initial: Awaited<ReturnType<LiveDisputes["plan"]>>,
    verified: Awaited<ReturnType<LiveDisputes["inspect"]>>,
  ) {
    const current = await this.plan(
      access,
      tx,
      initial.row.id,
      initial.row.revision,
    );
    assert(
      current.settings.version === initial.settings.version &&
        current.account.version === initial.account.version,
      "stale_version",
    );
    if (verified.reading)
      assert(
        await tx.verify(
          verified.reading,
          current.row.provider,
          current.row.store,
        ),
        "dispute_unverified",
      );
    return current;
  }
  async options(
    access: Access,
    id: string,
  ): Promise<DefenseOptions & { revision: number }> {
    const initial = await this.ports.run(access, (tx) =>
      this.plan(access, tx, id),
    );
    const verified = await this.inspect(initial);
    await this.ports.run(access, (tx) =>
      this.recheck(access, tx, initial, verified),
    );
    return { ...verified.options, revision: initial.row.revision };
  }
  async respond(access: Access, id: string, key: string, cmd: Reply) {
    assert(
      access.kind === "admin" ||
        (access.kind === "key" && access.grant.scopes.includes("disputes")),
      "forbidden",
    );
    assert(isRequestKey(key), "idempotency_required");
    const first = await this.ports.run(access, async (tx) =>
      (await tx.prior(id, key, cmd))
        ? undefined
        : this.plan(access, tx, id, cmd.revision),
    );
    const replay = async () => ({
      dispute: await this.detail(access, id),
      replayed: true,
    });
    if (!first) return replay();
    const verified = await this.inspect(first).catch(async (error) => {
      if (await this.ports.run(access, (tx) => tx.prior(id, key, cmd))) return;
      throw error;
    });
    if (!verified) return replay();
    verifyDecision(cmd, verified.options);
    const claim = await this.ports.run(access, async (tx) => {
      if (await tx.prior(id, key, cmd)) return;
      const { row, account } = await this.recheck(access, tx, first, verified);
      const attempt = await tx.reserve(row, key, cmd);
      return { attempt, keys: account.keys };
    });
    if (!claim) return replay();
    // Only this committed attempt may send a response. Never repeat an ambiguous external write.
    let result: DisputeResult = { outcome: "unknown" };
    try {
      result = await first.gateway.respond(
        claim.keys,
        first.row,
        cmd,
        claim.attempt.id,
      );
    } catch {
      /* Wait for authenticated evidence. */
    }
    await this.ports.run(
      { kind: "worker", tenant: claim.attempt.tenant },
      (tx) => tx.finish(id, claim.attempt.id, result),
    );
    return { dispute: await this.detail(access, id), replayed: false };
  }
  async reconcile(ref: Identity) {
    const gateway = this.ports.gateway(ref.provider);
    if (!gateway) return;
    const worker = { kind: "worker" as const, tenant: ref.tenant };
    const claim = await this.ports.run(worker, (tx) =>
      tx.claim(ref, !!gateway.read),
    );
    if (!claim) return;
    const reading = claim.keys
      ? await gateway.read?.(claim.keys, claim).catch(() => undefined)
      : undefined;
    if (gateway.read && !reading) return;
    await this.ports.run(worker, async (tx) => {
      const signals = await tx.signals(claim);
      if (signals.length)
        await tx.observe(claim, gateway.project(signals, reading), reading);
    });
  }
  async poll() {
    await Promise.all((await this.ports.due()).map((x) => this.reconcile(x)));
  }
}
