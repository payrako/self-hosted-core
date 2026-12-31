import type {
  AttemptIdentity,
  Pending,
  LiveConnector,
  LiveResult,
  LiveAccount,
} from "../public-api";
export type Transport = (url: URL, options: RequestInit) => Promise<Response>;
export type ReadResult = Awaited<ReturnType<LiveConnector["check"]>>["result"];
export const hosted = {
  flow: "hosted",
  currencies: ["EUR", "USD"],
  minAmount: 50,
  methods: ["hosted"],
  reference: (identity: AttemptIdentity) => identity.operation,
} as const;

export async function exchange(
  transport: Transport,
  url: URL,
  headers: Record<string, string>,
  body?: string | FormData,
  timeoutMs = 10000,
) {
  const response = await transport(url, {
    method: body === undefined ? "GET" : "POST",
    headers,
    body,
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const seconds = Number(response.headers.get("retry-after"));
  const retry =
    Number.isSafeInteger(seconds) && seconds > 0
      ? Math.min(seconds, 86400)
      : 60;
  const status = response.status;
  const reason =
    status === 401 || status === 403
      ? "credentials"
      : status === 429
        ? "throttled"
        : response.ok
          ? "unverified"
          : "provider";
  // Never include untrusted provider messages in an exception, log or user response.
  if (!response.ok || Number(response.headers.get("content-length")) > 262144) {
    await response.body?.cancel();
    return { status, reason, retry, data: undefined };
  }
  const data: unknown = await response.json().catch(() => undefined);
  return { status, reason, retry, data };
}

export function pending(reference: string, url?: string): Pending {
  return {
    status: "pending",
    reference,
    retryAfterSeconds: 60,
    ...(url
      ? {
          nextAction: {
            type: "redirect" as const,
            paymentMethod: "hosted",
            url,
          },
        }
      : {}),
  };
}
export function trustedLink(
  value: unknown,
  hosts: readonly string[],
  id: string,
) {
  if (typeof value !== "string" || value.length > 4096 || !URL.canParse(value))
    return;
  const u = new URL(value);
  if (
    u.protocol !== "https:" ||
    u.username ||
    u.password ||
    u.port ||
    !hosts.includes(u.hostname) ||
    u.pathname.split("/").at(-1) !== id
  )
    return;
  return u.href;
}
type HostedProtocol = {
  create(
    account: LiveAccount,
    input: AttemptIdentity & { enrollment?: boolean },
  ): Promise<Awaited<ReturnType<typeof exchange>>>;
  retrieve(
    account: LiveAccount,
    id: string,
  ): Promise<Awaited<ReturnType<typeof exchange>>>;
  parse(
    account: LiveAccount,
    input: AttemptIdentity,
    data: unknown,
    expectedId?: string,
  ): ReadResult;
};
export function hostedPayments(
  api: HostedProtocol,
): Pick<LiveConnector, "collect" | "check"> {
  return {
    async collect(account, input): Promise<LiveResult> {
      const response = await api.create(account, input);
      if ([401, 403].includes(response.status))
        return { status: "rejected", reason: "credentials" };
      if (response.status === 400)
        return { status: "rejected", reason: "invalid" };
      // Conflict, timeout and ambiguous body all reserve the order. No automatic retries.
      return api.parse(account, input, response.data) ?? { status: "unknown" };
    },
    async check(account, input, id) {
      const { data, retry, reason } = await api.retrieve(account, id);
      const result = api.parse(account, input, data, id);
      return { result, reason, retry };
    },
  };
}
