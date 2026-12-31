import { currencies, type Currency } from "../../../shared-kernel/money";
import { assert } from "../../../shared-kernel/rules";
import { kinds } from "../../../shared-kernel/operations";
import { capabilityMatrix } from "./capabilities";
import { isConnectorId } from "./names";
import type { Connector, Metrics } from "./ports";
import type { Intent } from "../../payments/public-api";

export type Requirement = {
  kind: Intent["kind"];
  currency: Currency;
  capture?: string;
  boundTo?: string;
  direct?: { paymentMethod: string };
};
const valid = (n: number, max = Number.MAX_SAFE_INTEGER) =>
  Number.isSafeInteger(n) && n >= 0 && n <= max;
export function validateId(id: string) {
  assert(isConnectorId(id), "invalid_connector_id");
}
function validateList<T>(list: readonly T[], allowed: readonly T[]) {
  return (
    Array.isArray(list) &&
    list.length > 0 &&
    list.length === new Set(list).size &&
    list.every((value) => allowed.includes(value))
  );
}
function snapshot(c: Connector): Connector {
  validateId(c.id);
  assert(
    c.mode === "simulation" || c.mode === "sandbox",
    "invalid_connector_mode",
  );
  assert(
    validateList(c.operations, kinds) && validateList(c.currencies, currencies),
    "invalid_connector_capabilities",
  );
  const { cost, success, latency } = c.metrics ?? {};
  assert(
    valid(cost, 10000) && valid(success, 10000) && valid(latency),
    "invalid_connector_metrics",
  );
  const common = {
    id: c.id,
    operations: Object.freeze([...c.operations]),
    currencies: Object.freeze([...c.currencies]),
    metrics: Object.freeze({ cost, success, latency }),
  };
  if (c.mode === "simulation")
    return Object.freeze({ ...common, mode: c.mode });
  assert(
    (!c.direct ||
      (c.direct.methods.length > 0 &&
        c.direct.methods.every((m) => /^[a-z][a-z0-9_-]{0,31}$/.test(m)) &&
        new Set(c.direct.methods).size === c.direct.methods.length &&
        new RegExp(c.direct.phonePattern).source.length > 0)) &&
      (c.webhookAck === undefined ||
        c.webhookAck === 200 ||
        c.webhookAck === 201) &&
      (c.verifyWebhook === undefined ||
        typeof c.verifyWebhook === "function") &&
      typeof c.send === "function" &&
      typeof c.lookup === "function" &&
      valid(c.timeoutMs, 30000) &&
      c.timeoutMs >= 1,
    "invalid_connector_adapter",
  );
  return Object.freeze({
    ...common,
    mode: c.mode,
    timeoutMs: c.timeoutMs,
    credentials:
      c.credentials &&
      Object.freeze({
        ...c.credentials,
        fields: Object.freeze([...c.credentials.fields]),
      }),
    send: c.send.bind(c),
    lookup: c.lookup.bind(c),
    verifyWebhook: c.verifyWebhook?.bind(c),
    direct:
      c.direct &&
      Object.freeze({
        methods: Object.freeze([...c.direct.methods]),
        phonePattern: c.direct.phonePattern,
      }),
    webhookAck: c.webhookAck,
  });
}

/** Per-process immutable allowlist. Expose descriptors, never serialize adapter objects. */
export class ConnectorRegistry {
  private readonly entries = new Map<string, Connector>();
  readonly providers: readonly string[];
  readonly metrics: Readonly<Record<string, Metrics>>;
  readonly matrix: ReturnType<typeof capabilityMatrix>;
  readonly direct: Readonly<
    Record<
      string,
      {
        methods: readonly string[];
        currencies: readonly Currency[];
        phonePattern: string;
      }
    >
  >;
  readonly simulations: readonly string[];
  constructor(connectors: readonly Connector[]) {
    assert(connectors.length, "empty_connector_registry");
    for (const input of connectors) {
      const connector = snapshot(input);
      assert(!this.entries.has(connector.id), "duplicate_connector");
      this.entries.set(connector.id, connector);
    }
    const rows = [...this.entries.values()];
    this.providers = Object.freeze([...this.entries.keys()]);
    this.direct = Object.freeze(
      Object.fromEntries(
        rows.flatMap((c) =>
          c.mode === "sandbox" && c.direct
            ? [[c.id, Object.freeze({ ...c.direct, currencies: c.currencies })]]
            : [],
        ),
      ),
    );
    this.simulations = Object.freeze(
      rows.filter((c) => c.mode === "simulation").map((c) => c.id),
    );
    this.metrics = Object.freeze(
      Object.fromEntries(rows.map((c) => [c.id, c.metrics])),
    );
    this.matrix = capabilityMatrix(rows);
    for (const row of Object.values(this.matrix)) Object.freeze(row);
    Object.freeze(this.matrix);
  }
  connector(id: string) {
    const connector = this.entries.get(id);
    assert(connector, "unknown_connector");
    return connector;
  }
  supports(id: string, request: Requirement) {
    const c = this.entries.get(id);
    const direct = c?.mode === "sandbox" ? c.direct : undefined;
    if (request.kind === "payment" && (direct || request.direct)) {
      if (
        !direct ||
        request.boundTo !== id ||
        !request.direct ||
        !direct.methods.includes(request.direct.paymentMethod)
      )
        return false;
    }
    return (
      !!c &&
      c.currencies.includes(request.currency) &&
      c.operations.includes(request.kind) &&
      (request.kind !== "payment" ||
        request.capture !== "manual" ||
        (c.operations.includes("capture") && c.operations.includes("cancel")))
    );
  }
}
