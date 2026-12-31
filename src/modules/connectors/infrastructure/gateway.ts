import { z } from "zod";
import { assert } from "../../../shared-kernel/rules";
import type { ConnectorRegistry } from "../application/registry";
import type {
  Webhook,
  Processor,
  Result,
  EvidenceReader,
  Dispatch,
  CredentialSource,
  SandboxAdapter,
} from "../application/ports";
import { currencies, maxAmount } from "../../../shared-kernel/money";
import { simulator, readEffect } from "./simulator";
import { nextAction } from "../../../platform/action";
import { reference } from "../../../platform/reference";

const confirmed = z.strictObject({ status: z.literal("confirmed"), reference });
const declined = z.strictObject({ status: z.literal("declined") });
const pending = z.strictObject({
  status: z.literal("pending"),
  reference,
  retryAfterSeconds: z.int().min(1).max(86400),
  nextAction: nextAction.optional(),
});
const result = z.discriminatedUnion("status", [
  confirmed,
  declined,
  pending,
  z.strictObject({ status: z.literal("unknown") }),
]);
const effectScope = {
  tenant: z.string().min(1),
  operation: z.uuid(),
  provider: z.string().min(1),
  amount: z.int().positive().max(maxAmount),
  currency: z.enum(currencies),
};
const scope = { ...effectScope, id: z.uuid() };
const evidence = z.discriminatedUnion("status", [
  confirmed.extend(scope),
  declined.extend(scope),
  pending,
]);

// An expired deadline cannot prove the absence of an effect. Late results are ignored.
async function bounded<T>(
  ms: number,
  call: (signal: AbortSignal) => Promise<T>,
): Promise<T | undefined> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => {
        resolve(undefined);
        controller.abort();
      }, ms);
    });
    return await Promise.race([timeout, call(controller.signal)]);
  } catch {
    // Never propagate a supplier exception, credential or raw response to HTTP or logs.
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

async function bindAccount(
  adapter: SandboxAdapter,
  tenant: string,
  resolve?: CredentialSource,
) {
  if (!adapter.credentials || !resolve) return adapter;
  const secret = await resolve(tenant, adapter.id);
  if (!secret) return adapter;
  adapter.credentials.validate(tenant, secret);
  return adapter.credentials.bind(tenant, secret);
}
export function gateway(
  catalog: ConnectorRegistry,
  resolve?: CredentialSource,
): Processor {
  return {
    supports(id, request, index) {
      if (!catalog.supports(id, request)) return false;
      return (
        catalog.connector(id).mode !== "simulation" ||
        simulator.supports(id, request, index)
      );
    },
    async send(dispatch: Dispatch): Promise<Result | { status: "not_sent" }> {
      const adapter = catalog.connector(dispatch.provider);
      if (!catalog.supports(adapter.id, dispatch.request))
        return { status: "unknown" };
      if (adapter.mode === "simulation") return simulator.send(dispatch);
      let bound: SandboxAdapter;
      try {
        bound = await bindAccount(adapter, dispatch.tenant, resolve);
      } catch {
        // The adapter has not run. Never report a local vault failure as a provider decline.
        return { status: "not_sent" };
      }
      const output = await bounded(adapter.timeoutMs, (signal) =>
        bound.send(structuredClone(dispatch), signal),
      );
      const parsed = result.safeParse(output);
      return parsed.success ? parsed.data : { status: "unknown" };
    },
  };
}
export const lookupFor =
  (catalog: ConnectorRegistry, resolve?: CredentialSource): EvidenceReader =>
  async (input, providerReference) => {
    if (!catalog.providers.includes(input.provider)) return;
    const adapter = catalog.connector(input.provider);
    if (adapter.mode === "simulation") return readEffect(input);
    const output = await bounded(adapter.timeoutMs, async (signal) =>
      (await bindAccount(adapter, input.tenant, resolve)).lookup(
        { ...input },
        signal,
        providerReference,
      ),
    );
    const parsed = evidence.safeParse(output);
    return parsed.success ? parsed.data : undefined;
  };

const eventIdentity = {
  ...effectScope,
  eventId: z.uuid(),
  paymentMethod: z.string().min(1).max(32).optional(),
  attempt: z.uuid(),
};
const verified = z.discriminatedUnion("outcome", [
  z.strictObject({
    ...eventIdentity,
    outcome: z.literal("succeeded"),
    reference,
  }),
  z.strictObject({ ...eventIdentity, outcome: z.literal("failed") }),
]);
export function verifierFor(registry: ConnectorRegistry) {
  return async (request: Webhook) => {
    const { provider, tenant } = request;
    assert(registry.providers.includes(provider), "not_found");
    const adapter = registry.connector(provider);
    assert(adapter.mode === "sandbox" && adapter.verifyWebhook, "not_found");
    const verify = adapter.verifyWebhook;
    const raw = await bounded(adapter.timeoutMs, (signal) =>
      verify(request, signal),
    );
    const parsed = verified.safeParse(raw);
    assert(
      parsed.success &&
        parsed.data.tenant === tenant &&
        parsed.data.provider === provider,
      "invalid_signature",
    );
    return parsed.data;
  };
}
