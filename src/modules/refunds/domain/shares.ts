import { allocate } from "../../../shared-kernel/money";
import { assert } from "../../../shared-kernel/rules";

// Consume shares in the same beneficiary order as the original collection.
export function refundShares(
  original: number,
  parts: number,
  prior: readonly (number[] | null)[],
  amount: number,
) {
  const remaining = allocate(original, parts);
  for (const allocation of prior) {
    assert(allocation && allocation.length === parts, "legacy_split_review");
    allocation.forEach((units, index) => {
      assert(
        Number.isSafeInteger(units) && units >= 0 && units <= remaining[index],
        "legacy_split_review",
      );
      remaining[index] -= units;
    });
  }
  let unallocated = amount;
  const distribution = remaining.map((available) => {
    const take = Math.min(available, unallocated);
    unallocated -= take;
    return take;
  });
  assert(unallocated === 0, "split_exhausted");
  return distribution;
}
