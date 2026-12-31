import { randomUUID } from "node:crypto";
import type { Drafts, Ticket } from "../application/ports";
import type { Sealer, Envelope } from "../../credentials/public-api";
import { assert } from "../../../shared-kernel/rules";

// One local replica. A restart expires all reviews. The durable payment ledger lives in PostgreSQL.
export class Reviews implements Drafts {
  private readonly items = new Map<
    string,
    { expires: number; owner: string; record: Envelope }
  >();
  constructor(
    private readonly vault: Sealer,
    private readonly clock = Date.now,
  ) {}
  private context(id: string) {
    return { tenant: id, provider: "review", version: 1 };
  }
  issue(value: Ticket) {
    for (const [id, r] of this.items)
      if (r.expires <= this.clock()) this.items.delete(id);
    assert(this.items.size < 500, "rate_limit");
    const id = randomUUID();
    this.items.set(id, {
      expires: this.clock() + 300000,
      owner: value.owner,
      record: this.vault.seal(this.context(id), {
        json: JSON.stringify(value),
      }),
    });
    setTimeout(() => this.forget(id), 300000).unref();
    return id;
  }
  get(id: string, scope: Ticket["scope"], owner: string) {
    const saved = this.items.get(id);
    assert(
      saved && saved.expires > this.clock() && saved.owner === owner,
      "setup_expired",
    );
    const value: Ticket = JSON.parse(
      this.vault.open(this.context(id), saved.record).json,
    );
    assert(
      value.scope.tenant === scope.tenant &&
        value.scope.provider === scope.provider &&
        value.owner === owner,
      "setup_expired",
    );
    return value;
  }
  forget(id: string) {
    this.items.delete(id);
  }
}
