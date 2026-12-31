import type { Connector } from "../../modules/connectors/public-api";

// Opt-in example. The simulator persists effects independently of Payrako's transactions.
export default function cobalt(): Connector {
  return {
    id: "cobalt",
    mode: "simulation",
    operations: ["payment", "refund"],
    currencies: ["EUR", "USD"],
    metrics: { cost: 22, success: 9880, latency: 175 },
  };
}
