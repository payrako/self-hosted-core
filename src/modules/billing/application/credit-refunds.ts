import { assert } from "../../../shared-kernel/rules";
import type { Command, Invoice, Schedule } from "../domain/billing";
import { allocateCredit } from "../domain/fiscal";
import type { Access, Ports, Store, Unit } from "./ports";
type Instruction = Extract<Command, { action: "credit" | "refundCredit" }>;

export async function checkAdjustment(
  db: Store,
  schedule: Schedule,
  invoice: Invoice,
) {
  if (schedule.paid === invoice.cycle) {
    const account = await db.account(schedule.id);
    assert(!account?.adjustment, "credit_conflict");
  }
}

// A payment and its amount always come from merchant-scoped, immutable documents.
async function resolve(tx: Unit, c: Instruction) {
  const { db } = tx;
  const invoice = await db.invoice(c.input.invoiceId);
  assert(invoice.status === "paid" && invoice.paymentId, "credit_not_paid");
  await checkAdjustment(db, await tx.lookup(invoice.subscriptionId), invoice);
  const notes = await db.notes(invoice.id);
  const before = notes
    .filter((n) => n.kind === "before_payment")
    .reduce((sum, n) => sum + n.total, 0);
  const original = {
    paymentId: invoice.paymentId,
    currency: invoice.currency,
    provider: invoice.provider,
    capturedAmount: invoice.total - before,
  };
  if (c.action === "credit") {
    assert(
      c.input.refund && c.input.kind === "after_payment",
      "credit_not_paid",
    );
    const amounts = allocateCredit(invoice, notes, c.input);
    return {
      input: { ...original, amount: amounts.total },
      attempt: 1,
      issue: () => db.credit(amounts),
    };
  }
  const { noteId, retryOf, expectedAmount, currency } = c.input;
  const note = notes.find((n) => n.id === noteId);
  assert(note, "not_found");
  assert(note.kind === "after_payment", "credit_not_paid");
  assert(
    note.total === expectedAmount && note.currency === currency,
    "stale_version",
  );
  const history = note.refunds ?? [],
    last = history.at(-1);
  assert(
    history.length < 10 &&
      (!last
        ? !retryOf
        : retryOf === last.id &&
          (last.status === "failed" || last.status === "reversed")),
    "credit_refund_conflict",
  );
  return {
    input: { ...original, amount: note.total },
    attempt: history.length + 1,
    issue: async () => ({ id: note.id, number: note.number }),
  };
}

export async function settleCredit(
  ports: Ports,
  scope: Access,
  c: Instruction,
  key: string,
  check: (tx: Unit) => Promise<string | undefined>,
) {
  const run = <T>(fn: (tx: Unit) => Promise<T>) => ports.run(scope, fn);
  const reply = async (id: string, replayed: boolean) =>
    run(async ({ db }) => {
      await db.invoice(c.input.invoiceId);
      const creditNote = await db.note(id, c.input.invoiceId);
      return { replayed, value: { action: c.action, creditNote } };
    });
  const initial = await run(async (tx) => {
    const prior = await check(tx);
    if (prior) return { prior };
    const { input } = await resolve(tx, c);
    return { verify: await tx.db.refunds.prepare(input) };
  });
  if (!initial.verify) return reply(initial.prior, true);
  // External read only. Release the lock and revalidate the whole decision on return.
  const proof = await initial.verify();
  const reserved = await run(async (tx) => {
    const prior = await check(tx);
    if (prior) return { id: prior };
    assert(proof, "refund_unverified");
    const { input, issue, attempt } = await resolve(tx, c);
    const note = await issue();
    const { id } = note;
    const dispatch = await tx.db.refunds.reserve(input, note, attempt, proof);
    await tx.db.remember(key, c, id);
    await tx.db.audit(c.action, id);
    return { id, dispatch };
  });
  // The document, authorization, audit, outbox and reservation have committed together.
  if (reserved.dispatch) await reserved.dispatch();
  return reply(reserved.id, !reserved.dispatch);
}
