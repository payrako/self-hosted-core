import type { NextAction } from "../../../shared-kernel/direct";
import type { Currency, Money } from "../../../shared-kernel/money";
import type { Intent } from "../../payments/public-api";

export type HostedPayment = Money & { id: string; returnUrl: string };
export interface HostedCheckout {
  checkout(payment: HostedPayment): Promise<{ session: string; url: string }>;
}
export interface RefundGateway {
  refund(
    payment: HostedPayment,
    reference: string,
  ): Promise<{ reference: string }>;
}

export type AttemptIdentity = Readonly<
  Money & {
    tenant: string;
    operation: string;
    /** Stable idempotency key for this send, including recovery lookups. */
    id: string;
    provider: string;
  }
>;
export type Dispatch = AttemptIdentity & {
  readonly enrollment?: boolean;
  readonly request: Intent;
  readonly parentReference?: string;
};
/** The PSP has accepted an asynchronous request. The merchant must never send it again. */
export type Pending = Readonly<{
  status: "pending";
  reference: string;
  retryAfterSeconds: number;
  nextAction?: NextAction;
}>;
export type LiveResult =
  | Result
  | { status: "declined"; reference: string }
  | { status: "rejected"; reason: string };
export type Result =
  | Pending
  | { status: "confirmed"; reference: string }
  | { status: "declined" }
  | { status: "unknown" };
export type Evidence = AttemptIdentity &
  Exclude<Result, { status: "unknown" | "pending" }>;
export type EvidenceReader = (
  attempt: AttemptIdentity,
  providerReference?: string,
) => Promise<Evidence | Pending | undefined>;
export interface Processor {
  supports(provider: string, request: Intent, index: number): boolean;
  /** Local admission can fail before any PSP request is sent. */
  send(dispatch: Dispatch): Promise<Result | { status: "not_sent" }>;
}

export type Metrics = Readonly<{
  cost: number;
  success: number;
  latency: number;
}>;
export type Descriptor = Readonly<{
  id: string;
  operations: readonly Intent["kind"][];
  currencies: readonly Currency[];
  metrics: Metrics;
}>;
/** No client, transport, credentials or callbacks are needed for the built-in simulator. */
export type Simulator = Descriptor & { readonly mode: "simulation" };
export type Webhook = Readonly<{
  tenant: string;
  provider: string;
  raw: Uint8Array;
  headers: Readonly<Record<string, string | readonly string[] | undefined>>;
}>;
export type VerifiedOutcome = Omit<AttemptIdentity, "id"> & {
  eventId: string;
  attempt: string;
  paymentMethod?: string;
} & ({ outcome: "succeeded"; reference: string } | { outcome: "failed" });
export type CredentialSource = (
  tenant: string,
  provider: string,
) => Promise<Readonly<Record<string, string>> | undefined>;
export type SandboxAdapter = Descriptor & {
  /** Optional merchant-specific binding. A default adapter stays available until the merchant opts in. */
  readonly credentials?: {
    readonly fields: readonly string[];
    provision?: (tenant: string) => Readonly<Record<string, string>>;
    validate(tenant: string, values: Readonly<Record<string, string>>): void;
    bind(
      tenant: string,
      values: Readonly<Record<string, string>>,
    ): SandboxAdapter;
  };
  readonly mode: "sandbox";
  readonly timeoutMs: number;
  /** A direct payment requires explicit binding to this PSP and an eligible method. */
  readonly direct?: Readonly<{
    methods: readonly string[];
    phonePattern: string;
  }>;
  readonly webhookAck?: 200 | 201;
  send(input: Dispatch, signal: AbortSignal): Promise<Result>;
  verifyWebhook?(
    input: Webhook,
    signal: AbortSignal,
  ): Promise<VerifiedOutcome | undefined>;
  lookup(
    input: AttemptIdentity,
    signal: AbortSignal,
    providerReference?: string,
  ): Promise<Evidence | Pending | undefined>;
};
export type Connector = Simulator | SandboxAdapter;
