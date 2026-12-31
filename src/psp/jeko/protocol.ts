import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type {
  AttemptIdentity,
  Dispatch,
  Evidence,
  Pending,
  Result,
  SandboxAdapter,
  Webhook,
  VerifiedOutcome,
} from "../../modules/connectors/public-api";

export const methods = ["orange", "wave", "djamo", "mtn", "moov"] as const;
export type Method = (typeof methods)[number];
export const phonePattern = "^\\+?2250[157]\\d{8}$";
export function usesUssd(method: Method): method is "mtn" | "moov" {
  return method === "mtn" || method === "moov";
}

export type Account = Readonly<{
  storeId: string;
  apiKey: string;
  apiKeyId: string;
  webhookSecret: string;
  successUrl: string;
  errorUrl: string;
  operatorOrigins: Readonly<Record<"orange" | "djamo" | "wave", string>>;
}>;
export type DirectAccount = Omit<Account, "webhookSecret">;
export type Config = {
  account(tenant: string): DirectAccount;
  exchange(url: URL, init: RequestInit): Promise<Response>;
};
const base = "https://api.jeko.africa/partner_api/payment_requests";
const direct = z.strictObject({
  paymentMethod: z.enum(methods),
  payerPhone: z.string().regex(new RegExp(phonePattern)),
});
const state = z.enum(["pending", "success", "error"]);
const amount = z.object({
  amount: z.int().positive().multipleOf(100),
  currency: z.literal("XOF"),
});
const transaction = z.object({ id: z.string().min(1), amount, status: state });
const payment = z.object({
  id: z.uuid(),
  reference: z.string(),
  storeId: z.uuid(),
  type: z.literal("redirect"),
  paymentMethod: z.enum(methods),
  status: state,
  errorReason: z.string().nullish(),
  redirectUrl: z.string().nullish(),
  transaction: transaction.nullish(),
});
type Payment = z.infer<typeof payment>;
const receipt = transaction.extend({
  status: z.literal("success"),
  transactionType: z.literal("payment"),
  storeId: z.uuid(),
  paymentMethod: z.enum(methods),
  transactionDetails: z.object({ id: z.uuid(), reference: z.string() }),
});

export function reference(input: AttemptIdentity, method: Method) {
  return ["pr", input.operation, input.id, method].join("_");
}
function parseReference(value: string, method: Method) {
  const [prefix, operation, attempt, network, ...extra] = value.split("_");
  if (
    prefix !== "pr" ||
    network !== method ||
    extra.length ||
    !z.uuid().safeParse(operation).success ||
    !z.uuid().safeParse(attempt).success
  )
    return;
  return { operation, attempt };
}
export function retryAfter(response: Response) {
  const value = Number(response.headers.get("retry-after"));
  return Number.isSafeInteger(value) && value >= 1
    ? Math.min(86400, value)
    : 60;
}
function operatorAction(
  row: Payment,
  account: DirectAccount,
): Pending["nextAction"] {
  const paymentMethod = row.paymentMethod;
  // For USSD the response can contain a Jèko-hosted waiting page. It must never be opened.
  if (usesUssd(paymentMethod)) return { type: "ussd", paymentMethod };
  if (
    !row.redirectUrl ||
    row.redirectUrl.length > 4096 ||
    !URL.canParse(row.redirectUrl)
  )
    return;
  const url = new URL(row.redirectUrl);
  if (
    url.username ||
    url.password ||
    url.origin !== account.operatorOrigins[paymentMethod] ||
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && url.hostname === "127.0.0.1")) ||
    url.hostname === "jeko.africa" ||
    url.hostname.endsWith(".jeko.africa")
  )
    return;
  return { type: "redirect", url: url.href, paymentMethod };
}

function readStatus(
  input: AttemptIdentity,
  row: Payment,
  response: Response,
): Evidence | Pending | undefined {
  if (row.reference !== reference(input, row.paymentMethod)) return;
  if (row.status === "pending")
    return {
      status: "pending",
      reference: row.id,
      retryAfterSeconds: retryAfter(response),
    };
  const tx = row.transaction;
  // Expiration can be followed by an operator success. Never turn it into a decline.
  if (
    !tx ||
    tx.status !== row.status ||
    tx.amount.amount !== input.amount * 100 ||
    tx.amount.currency !== input.currency ||
    row.errorReason === "EXPIRED"
  )
    return;
  const { tenant, operation, id, provider, amount, currency } = input;
  const identity = { tenant, operation, id, provider, amount, currency };
  return row.status === "success"
    ? { ...identity, status: "confirmed", reference: row.id }
    : { ...identity, status: "declined" };
}
async function request(
  config: Config,
  account: DirectAccount,
  signal: AbortSignal,
  payload?: object,
  id?: string,
) {
  const response = await config.exchange(new URL(id ? base + "/" + id : base), {
    method: id ? "GET" : "POST",
    signal,
    redirect: "error",
    headers: {
      "Content-Type": "application/json",
      "X-API-KEY": account.apiKey,
      "X-API-KEY-ID": account.apiKeyId,
    },
    body: payload ? JSON.stringify(payload) : undefined,
  });
  // A provider error can consume the reference while the request is still payable.
  if (!response.ok) {
    await response.body?.cancel();
    return;
  }
  const parsed = payment.safeParse(await response.json());
  if (
    !parsed.success ||
    parsed.data.storeId !== account.storeId ||
    (id && parsed.data.id !== id)
  )
    return;
  return { row: parsed.data, response };
}
export async function sendDirect(
  config: Config,
  input: Dispatch,
  signal: AbortSignal,
): Promise<Result> {
  const cmd = input.request;
  if (
    input.provider !== "jeko" ||
    input.currency !== "XOF" ||
    cmd.kind !== "payment" ||
    cmd.capture !== "auto" ||
    cmd.boundTo !== input.provider ||
    cmd.amount !== input.amount ||
    cmd.currency !== input.currency ||
    !Number.isSafeInteger(input.amount * 100) ||
    input.amount < 1
  )
    return { status: "unknown" };
  const { paymentMethod, payerPhone } = direct.parse(cmd.direct);
  const account = config.account(input.tenant);
  const result = await request(config, account, signal, {
    storeId: account.storeId,
    amountCents: input.amount * 100,
    currency: input.currency,
    reference: reference(input, paymentMethod),
    paymentDetails: {
      type: "redirect",
      data: {
        paymentMethod,
        forceProviderDirect: true,
        payerPhone: payerPhone.startsWith("+") ? payerPhone : "+" + payerPhone,
        successUrl: account.successUrl,
        errorUrl: account.errorUrl,
      },
    },
  });
  if (!result || result.row.paymentMethod !== paymentMethod)
    return { status: "unknown" };
  const { row, response } = result;
  const outcome = readStatus(input, row, response);
  if (outcome?.status === "confirmed")
    return { status: "confirmed", reference: outcome.reference };
  if (outcome?.status === "declined") return { status: "declined" };
  if (!outcome) return { status: "unknown" };
  const nextAction = operatorAction(row, account);
  return { ...outcome, ...(nextAction ? { nextAction } : {}) };
}
type SignedConfig = Omit<Config, "account"> & {
  account(tenant: string): Account;
};
function authentic(secret: string, input: Webhook) {
  const signature = input.headers["jeko-signature"];
  if (typeof signature !== "string" || !/^[a-f0-9]{64}$/.test(signature))
    return false;
  const mac = createHmac("sha256", secret).update(input.raw).digest();
  return timingSafeEqual(mac, Buffer.from(signature, "hex"));
}
export function verifyReceipt(
  account: Pick<Account, "webhookSecret" | "storeId">,
  input: Webhook,
): VerifiedOutcome | undefined | null {
  if (!authentic(account.webhookSecret, input)) return null;
  if (
    input.provider !== "jeko" ||
    input.headers["jeko-event"] !== "TRANSACTION_COMPLETED"
  )
    return;
  const data = receipt.safeParse(
    JSON.parse(Buffer.from(input.raw).toString("utf8")),
  );
  if (!data.success || data.data.storeId !== account.storeId) return;
  const event = data.data;
  const ids = parseReference(
    event.transactionDetails.reference,
    event.paymentMethod,
  );
  if (!ids) return;
  // This adapter admits one successful collection per payment request. Transaction IDs
  // can be opaque strings. The signed request UUID deduplicates store/business deliveries.
  const reference = event.transactionDetails.id;
  return {
    ...ids,
    tenant: input.tenant,
    provider: input.provider,
    amount: event.amount.amount / 100,
    currency: "XOF",
    paymentMethod: event.paymentMethod,
    eventId: reference,
    outcome: "succeeded",
    reference,
  };
}

export async function lookupDirect(
  config: Config,
  input: AttemptIdentity,
  signal: AbortSignal,
  providerReference?: string,
  method?: Method,
) {
  if (
    input.currency !== "XOF" ||
    input.provider !== "jeko" ||
    !providerReference ||
    !z.uuid().safeParse(providerReference).success
  )
    return;
  const result = await request(
    config,
    config.account(input.tenant),
    signal,
    undefined,
    providerReference,
  );
  if (method && result?.row.paymentMethod !== method) return;
  return result && readStatus(input, result.row, result.response);
}
export function createJeko(config: SignedConfig): SandboxAdapter {
  return {
    id: "jeko",
    mode: "sandbox",
    operations: ["payment"],
    currencies: ["XOF"],
    direct: { methods, phonePattern },
    timeoutMs: 8000,
    webhookAck: 200,
    // Neutral test routing estimates, never used for unbound orders.
    metrics: { cost: 0, success: 0, latency: 0 },
    send: (input, signal) => sendDirect(config, input, signal),
    lookup: (input, signal, providerReference) =>
      lookupDirect(config, input, signal, providerReference),
    async verifyWebhook(input) {
      return verifyReceipt(config.account(input.tenant), input) ?? undefined;
    },
  };
}
