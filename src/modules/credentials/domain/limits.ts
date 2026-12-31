import { assert } from "../../../shared-kernel/rules";

export type Ceilings = {
  dailyLimit: number;
  directMax: number;
  hostedMax: number;
};
export type ApiLimits = Ceilings & { version: number; accepting: boolean };
export function effective(
  saved: ApiLimits | undefined,
  caps: Ceilings,
): ApiLimits {
  if (!saved) return { ...caps, version: 0, accepting: true };
  return {
    ...saved,
    dailyLimit: Math.min(saved.dailyLimit, caps.dailyLimit),
    directMax: Math.min(saved.directMax, caps.directMax),
    hostedMax: Math.min(saved.hostedMax, caps.hostedMax),
  };
}
export function reviseLimits(
  current: ApiLimits,
  next: ApiLimits,
  caps: Ceilings,
): ApiLimits {
  assert(next.version === current.version, "stale_version");
  for (const [key, min] of [
    ["dailyLimit", 1],
    ["directMax", 1],
    ["hostedMax", 50],
  ] as const) {
    assert(
      Number.isSafeInteger(next[key]) &&
        next[key] >= min &&
        next[key] <= caps[key],
      "invalid_limit",
    );
  }
  return {
    accepting: next.accepting,
    version: next.version + 1,
    dailyLimit: next.dailyLimit,
    directMax: next.directMax,
    hostedMax: next.hostedMax,
  };
}
export function permit(limits: ApiLimits, amount: number, hosted: boolean) {
  assert(limits.accepting, "collection_paused");
  assert(
    amount <= (hosted ? limits.hostedMax : limits.directMax),
    "amount_exceeded",
  );
}
