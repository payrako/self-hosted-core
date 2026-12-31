import { assert } from "../../../shared-kernel/rules";
import {
  amountDue,
  balance,
  summary,
  type Intent,
  type Target,
} from "../domain/live";
import type { Ports, Store } from "./ports";
import type { RefundAnswer } from "../../connectors/public-api";

import type {
  Approval,
  Proof,
  RefundSummary,
  CreditRefunds,
} from "../domain/credit";

// Shared by independent refunds and credit notes. No network calls while holding a merchant lock.
export class RefundExecution {
  constructor(private readonly ports: Ports) {}
  describe(t: Target, enabled: boolean, credit = false) {
    const gw = this.ports.gateway(t.provider);
    return balance(t, !!gw, !!gw?.needsCaptureProof, enabled, credit);
  }
  async plan(
    tx: Store,
    i: Pick<Intent, "paymentId" | "amount" | "currency"> | Approval,
    expected?: number,
  ) {
    const settings = await tx.settings();
    assert(tx.available && settings.enabled && !tx.paused, "refund_disabled");
    const t = await tx.target(i.paymentId);
    const credit = "capturedAmount" in i;
    if (credit)
      assert(
        t.provider === i.provider && t.amount === i.capturedAmount,
        "refund_review",
      );
    const amount = amountDue(this.describe(t, true, credit), i, expected);
    const gateway = this.ports.gateway(t.provider);
    assert(gateway, "refund_unsupported");
    const prepared = await tx.keys(t);
    const snapshot = {
      tenant: tx.tenant,
      paymentId: t.id,
      provider: t.provider,
      store: t.store,
      currency: t.currency,
      session: prepared.session,
      attempt: prepared.attempt,
      accountVersion: prepared.version,
      version: settings.version,
      refunded: t.refunded,
      captured: t.captured,
      amount,
    };
    return {
      async verify(): Promise<Proof | undefined> {
        try {
          const original = await gateway.prepare(prepared.keys, {
            ...t,
            session: prepared.session,
            attempt: prepared.attempt,
          });
          if (original) return { ...snapshot, original };
        } catch {
          /* Read-only verification failed. */
        }
        return undefined;
      },
      reserve: async (
        key: string,
        intent: Intent,
        proof: Proof,
        link?: { id: string; attempt: number },
      ) => {
        assert(
          Object.entries(snapshot).every(
            ([k, v]) => v === proof[k as keyof typeof snapshot],
          ),
          "stale_version",
        );
        const row = await tx.add(key, intent, t, proof.original, amount, link);
        const dispatch = async () => {
          let result: RefundAnswer = { status: "unknown" };
          try {
            result = await gateway.send(prepared.keys, row);
          } catch {
            /* Preserve the reservation for read-only recovery. */
          }
          await this.ports.run(
            { kind: "worker", tenant: snapshot.tenant },
            (store) => store.result(row.id, result, "provider"),
          );
        };
        return { id: row.id, dispatch };
      },
    };
  }
  forCredits(tx: Store): CreditRefunds {
    return {
      eligibility: async (id) => {
        const enabled =
          tx.available && !tx.paused && (await tx.settings()).enabled;
        const { remaining, blocked, otherFlow } = this.describe(
          await tx.target(id),
          enabled,
          true,
        );
        return { remaining, blocked, otherFlow };
      },
      history: async (ids) => {
        const map = new Map<string, RefundSummary[]>();
        for (const row of await tx.linked(ids)) {
          const key = row.creditNoteId!;
          const rows = map.get(key) ?? [];
          rows.push(summary(row));
          map.set(key, rows);
        }
        return map;
      },
      prepare: async (input) => (await this.plan(tx, input)).verify,
      reserve: async (input, { id, number }, attempt, proof) => {
        const plan = await this.plan(tx, input);
        const reference = [number, id, attempt].join(".");
        // The internal key namespace is outside the merchant Idempotency-Key alphabet.
        const reservation = await plan.reserve(
          "credit/" + reference,
          { ...input, reason: "requested_by_customer", reference },
          proof,
          { id, attempt },
        );
        return reservation.dispatch;
      },
    };
  }
}
