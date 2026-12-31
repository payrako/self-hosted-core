import { secret, destination } from "../transport/v1/provider-input";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type {
  AttemptIdentity,
  Dispatch,
  Evidence,
  Pending,
  Result,
} from "../modules/connectors/public-api";

type Keys = { apiKey: string; apiKeyId: string };
type Store = { id: string; name: string };
type Account = Keys & {
  storeId: string;
  name: string;
  successUrl: string;
  errorUrl: string;
};
type Receipt = {
  identity: AttemptIdentity;
  store: Store;
  reference: string;
  method: string;
  createdAt: number;
  status: "unknown" | "confirmed" | "pending" | "declined" | "rejected";
  requestId?: string;
  reason?: string;
  nextAction?: Pending["nextAction"];
  checkAfter?: number;
};
export type State = { account?: Account; last?: Receipt };
export type Journal = {
  load(): { revision: number; state: State };
  save(revision: number, state: State, event: string): void;
};
type Gateway = {
  methods: readonly string[];
  phonePattern: string;
  reference(input: AttemptIdentity, method: string): string;
  stores(keys: Keys): Promise<Store[] | string>;
  collect(
    account: Account,
    input: Dispatch,
  ): Promise<Result | { status: "rejected"; reason: string }>;
  check(
    account: Account,
    input: AttemptIdentity,
    id: string,
    method: string,
  ): Promise<{
    result: Evidence | Pending | undefined;
    retry: number;
    reason: string;
  }>;
};
const maxAmount = 1000;
const command = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("state") }),
  z.strictObject({
    action: z.literal("discover"),
    apiKey: secret,
    apiKeyId: secret,
  }),
  z.strictObject({
    action: z.literal("save"),
    ticket: z.uuid(),
    storeId: z.uuid(),
    successUrl: destination,
    errorUrl: destination,
  }),
  z.strictObject({ action: z.literal("remove"), revision: z.int() }),
  z.strictObject({
    action: z.literal("prepare"),
    revision: z.int(),
    amount: z.int().positive().max(maxAmount),
    method: z.string().max(32),
    phone: z.string().max(18),
  }),
  z.strictObject({
    action: z.literal("confirm"),
    ticket: z.uuid(),
    consent: z.literal(true),
  }),
  z.strictObject({
    action: z.literal("check"),
    id: z.uuid(),
    requestId: z.uuid().optional(),
  }),
]);
type Token = {
  session: string;
  revision: number;
  ticket: string;
  expires: number;
};
type Review = Token & { amount: number; phone: string; method: string };
type Discovery = Token & { keys: Keys; stores: Store[] };
const open = (last?: Receipt) =>
  last?.status === "pending" || last?.status === "unknown";
const storeOf = (a: Account): Store => ({ id: a.storeId, name: a.name });
export class Trial {
  private setup?: Discovery;
  private review?: Review;
  private busy = false;
  constructor(
    private readonly journal: Journal,
    private readonly gateway: Gateway,
    private readonly clock = Date.now,
  ) {}
  private view() {
    const {
      revision,
      state: { last, account },
    } = this.journal.load();
    return {
      revision,
      maxAmount,
      methods: this.gateway.methods,
      phonePattern: this.gateway.phonePattern,
      store: account && storeOf(account),
      last: last && {
        id: last.identity.id,
        amount: last.identity.amount,
        store: last.store,
        method: last.method,
        reference: last.reference,
        status: last.status,
        createdAt: last.createdAt,
        requestId: last.requestId,
        checkAfter: last.checkAfter,
        reason: last.reason,
        nextAction:
          last.status === "pending" &&
          this.clock() - last.createdAt < 30 * 60 * 1000
            ? last.nextAction
            : undefined,
      },
    };
  }
  // A single-user local tool. Drafts die on restart or after five minutes. Neither
  // the full number nor an unverified key ever enters the durable journal.
  expire() {
    if (this.setup && this.setup.expires <= this.clock())
      this.setup = undefined;
    if (this.review && this.review.expires <= this.clock())
      this.review = undefined;
  }
  async handle(session: string, body: unknown) {
    this.expire();
    const parsed = command.safeParse(body);
    if (!parsed.success) return { error: "invalid" };
    const c = parsed.data;
    if (c.action === "state") return this.view();
    if (this.busy) return { error: "busy" };
    this.busy = true;
    try {
      const { revision, state } = this.journal.load();
      const { account, last } = state;
      const issue = () => ({
        session,
        revision,
        ticket: randomUUID(),
        expires: this.clock() + 300000,
      });
      const valid = (token: Token, ticket: string) =>
        token.session === session &&
        token.revision === revision &&
        token.ticket === ticket;
      switch (c.action) {
        case "discover": {
          this.setup = undefined;
          const keys = { apiKey: c.apiKey, apiKeyId: c.apiKeyId };
          const stores = await this.gateway
            .stores(keys)
            .catch(() => "provider");
          if (typeof stores === "string") return { error: stores };
          if (!stores.length) return { error: "no_store" };
          this.setup = { ...issue(), keys, stores };
          return { ticket: this.setup.ticket, stores };
        }
        case "save": {
          const draft = this.setup;
          if (!draft || !valid(draft, c.ticket)) return { error: "expired" };
          const store = draft.stores.find((s) => s.id === c.storeId);
          if (!store) return { error: "invalid" };
          if (open(last) && last?.store.id !== store.id)
            return { error: "pending" };
          this.setup = undefined;
          this.review = undefined;
          this.journal.save(
            revision,
            {
              last: last?.store.id === store.id ? last : undefined,
              account: {
                ...draft.keys,
                storeId: store.id,
                name: store.name,
                successUrl: c.successUrl,
                errorUrl: c.errorUrl,
              },
            },
            "configured",
          );
          return this.view();
        }
        case "remove": {
          if (c.revision !== revision) return { error: "expired" };
          this.review = undefined;
          this.setup = undefined;
          this.journal.save(
            revision,
            { last: last && { ...last, nextAction: undefined } },
            "removed",
          );
          return this.view();
        }
        case "prepare": {
          if (!account || c.revision !== revision) return { error: "expired" };
          if (open(last)) return { error: "pending" };
          if (!this.gateway.methods.includes(c.method))
            return { error: "invalid" };
          if (!new RegExp(this.gateway.phonePattern).test(c.phone))
            return { error: "phone" };
          const phone = c.phone.startsWith("+") ? c.phone : "+" + c.phone;
          const { amount, method } = c;
          this.review = { ...issue(), phone, amount, method };
          return {
            ticket: this.review.ticket,
            store: storeOf(account),
            phone,
            amount,
            method,
          };
        }
        case "confirm": {
          const draft = this.review;
          if (!account || !draft || !valid(draft, c.ticket))
            return { error: "expired" };
          if (open(last)) return { error: "pending" };
          this.review = undefined;
          const { amount, method, phone } = draft;
          const identity: AttemptIdentity = {
            operation: randomUUID(),
            id: randomUUID(),
            tenant: "local-merchant",
            amount,
            currency: "XOF",
            provider: "jeko",
          };
          const receipt: Receipt = {
            identity,
            method,
            store: storeOf(account),
            createdAt: this.clock(),
            status: "unknown",
            reference: this.gateway.reference(identity, method),
          };
          // Commit before any network I/O. Crashes and timeouts cannot replay a POST.
          this.journal.save(revision, { account, last: receipt }, "dispatch");
          const result = await this.gateway
            .collect(account, {
              ...identity,
              request: {
                kind: "payment",
                currency: "XOF",
                boundTo: identity.provider,
                capture: "auto",
                amount,
                direct: { paymentMethod: method, payerPhone: phone },
              },
            })
            .catch(() => ({ status: "unknown" as const }));
          receipt.status = result.status;
          if (result.status === "rejected") receipt.reason = result.reason;
          if (result.status === "confirmed" || result.status === "pending")
            receipt.requestId = result.reference;
          if (result.status === "pending") {
            receipt.nextAction = result.nextAction;
            receipt.checkAfter = this.clock() + result.retryAfterSeconds * 1000;
          }
          this.journal.save(
            revision + 1,
            { account, last: receipt },
            receipt.status,
          );
          return this.view();
        }
        case "check": {
          if (
            !account ||
            !last ||
            last.store.id !== account.storeId ||
            last.identity.id !== c.id
          )
            return { error: "expired" };
          if (
            !open(last) ||
            (last.checkAfter && last.checkAfter > this.clock())
          )
            return this.view();
          const id = last.requestId ?? c.requestId;
          if (!id) return { error: "request_id" };
          const { result, retry, reason } = await this.gateway
            .check(account, last.identity, id, last.method)
            .catch(() => ({
              result: undefined,
              retry: 60,
              reason: "provider",
            }));
          last.checkAfter =
            this.clock() +
            1000 *
              (result?.status === "pending" ? result.retryAfterSeconds : retry);
          if (!result) {
            last.reason = reason;
            last.status = "unknown";
            last.nextAction = undefined;
          } else {
            last.reason = undefined;
            last.requestId = id;
            last.status = result.status;
            if (result.status !== "pending") {
              last.nextAction = undefined;
              last.checkAfter = undefined;
            }
          }
          this.journal.save(
            revision,
            { account, last },
            "check_" + last.status,
          );
          return this.view();
        }
      }
    } finally {
      this.busy = false;
    }
  }
}
