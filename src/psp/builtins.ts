import { kinds } from "../shared-kernel/operations";
import { currencies } from "../shared-kernel/money";
import type { Simulator } from "../modules/connectors/public-api";

// The v1 default policy and its two legacy analytics fields stay stable.
const common = {
  mode: "simulation",
  operations: kinds,
  currencies,
} as const;
export const builtins = [
  {
    ...common,
    id: "atlas",
    metrics: { cost: 28, success: 9850, latency: 210 },
  },
  {
    ...common,
    id: "boreal",
    metrics: { cost: 32, success: 9920, latency: 150 },
  },
] as const satisfies readonly Simulator[];
