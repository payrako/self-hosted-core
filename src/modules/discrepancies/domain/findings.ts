import {
  reconcile,
  type Pair,
  type LoadedLine,
} from "../../settlements/public-api";
import {
  elapsed,
  type Policy,
  type Kind,
  type Finding,
  type Evidence,
} from "./case";

export type Fact = Omit<Evidence, "issues" | "variance" | "feeDelta"> & {
  id: string;
  condition: string;
};
export type Signal = { id: string; evidence: Evidence; detail?: unknown };

export function inspectPayout(
  pair: Pair,
  items: LoadedLine[],
  now: Date,
  policy: Policy,
): Signal | undefined {
  const result = reconcile(pair, items);
  const issues = result.issues
    .filter(
      (i) =>
        i !== "missing_credit" || elapsed(pair.date, now, policy.graceHours),
    )
    .sort();
  if (!issues.length) return;
  return {
    id: pair.id,
    evidence: {
      reference: pair.payout,
      provider: pair.provider,
      date: pair.date,
      currency: pair.currency,
      amount: pair.declared,
      variance: result.variance,
      feeDelta: result.feeDelta,
      reason: null,
      issues,
    },
    // A different line or association invalidates an acceptance, even if totals cancel out.
    detail: [
      pair.rate?.id,
      pair.manual,
      pair.credit?.id,
      result.lines
        .filter((l) => l.issues.length)
        .map((l) => [
          l.item,
          l.expected,
          l.payment?.status,
          l.issues,
          ...(l.kind === "refund"
            ? [
                l.refundRef,
                l.refund?.id,
                l.refund?.status,
                l.refund?.noteId,
                l.gross,
              ]
            : []),
        ]),
    ],
  };
}
export function inspectOther(
  kind: Exclude<Kind, "payout">,
  row: Fact,
  now: Date,
  policy: Policy,
): Signal | undefined {
  const { id, condition, ...facts } = row;
  const late = elapsed(row.date, now, policy.graceHours);
  let issue: Finding;
  switch (kind) {
    case "refund":
      if (!late) return;
      issue =
        condition === "pending" || condition === "unknown"
          ? "refund_unresolved"
          : condition === "failed" || condition === "reversed"
            ? "refund_unsettled"
            : "refund_missing";
      break;
    case "credit":
      if (condition === "changed") issue = "source_changed";
      else if (policy.orphans && late) issue = "orphan_credit";
      else return;
      break;
    case "payment":
      if (!late) return;
      if (condition === "confirmed" && !policy.orphans) return;
      issue = condition === "confirmed" ? "unallocated" : "overdue";
      break;
    case "receipt":
      issue =
        condition === "conflict" ? "receipt_conflict" : "unmatched_receipt";
      break;
    case "source":
      issue = "source_failure";
      break;
    case "delivery":
      issue = "delivery_failed";
      break;
  }
  return {
    id,
    evidence: { ...facts, issues: [issue], variance: null, feeDelta: null },
    detail: condition,
  };
}
