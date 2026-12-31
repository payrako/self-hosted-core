import type { AttemptIdentity, LiveResult } from "./ports";
import type { LiveAccount } from "./live-account";

export type Mandate = { customer: string; method: string };
export interface RecurringGateway {
  mandate(
    keys: LiveAccount,
    first: AttemptIdentity,
    requestId: string,
  ): Promise<Mandate | undefined>;
  renew(
    keys: LiveAccount,
    input: AttemptIdentity,
    mandate: Mandate,
  ): Promise<LiveResult>;
}
