import { kinds } from "../../../shared-kernel/operations";
import type { Connector } from "./ports";
// Hosted adapters have no verified dispatch or evidence path.
import { hostedOnly } from "./names";
const hostedCapabilities = new Set<string>(["payment", "refund"]);
export function capabilityMatrix(connectors: readonly Connector[]) {
  const rows = connectors.map(
    (c) =>
      [
        c.id,
        Object.fromEntries(
          kinds.map((kind) => [
            kind,
            c.operations.includes(kind)
              ? c.mode === "simulation"
                ? "simulated"
                : "sandbox"
              : "unavailable",
          ]),
        ),
      ] as const,
  );
  const hosted = hostedOnly.map(
    (id) =>
      [
        id,
        Object.fromEntries(
          kinds.map((kind) => [
            kind,
            hostedCapabilities.has(kind) ? "unverified_adapter" : "unavailable",
          ]),
        ),
      ] as const,
  );
  return Object.fromEntries([...rows, ...hosted]);
}
