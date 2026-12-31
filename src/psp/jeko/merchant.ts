import { z } from "zod";
import type {
  AttemptIdentity,
  Dispatch,
} from "../../modules/connectors/public-api";
import {
  lookupDirect,
  sendDirect,
  reference,
  methods,
  phonePattern,
  retryAfter,
  type Config,
  type DirectAccount,
} from "./protocol";

const store = z.object({ id: z.uuid(), name: z.string().min(1).max(300) });
const network = z.enum(methods);
const api = "https://api.jeko.africa";
const origins = {
  wave: "https://pay.wave.com",
  orange: "https://webpay.orange.ci",
  djamo: "https://pay.djamo.com",
};
type Keys = Pick<DirectAccount, "apiKey" | "apiKeyId">;
type Merchant = Omit<DirectAccount, "operatorOrigins">;

// The merchant process has no configurable base URL or access to the sandbox catalog.
export function merchantJeko(transport: Config["exchange"]) {
  async function exchange(url: URL, init: RequestInit) {
    if (
      url.origin !== api ||
      url.username ||
      url.password ||
      !/^\/partner_api\/(stores|payment_requests(?:\/[a-f0-9-]{36})?)$/i.test(
        url.pathname,
      ) ||
      url.search ||
      url.hash
    )
      throw Error("invalid_endpoint");
    return transport(url, { ...init, redirect: "error", cache: "no-store" });
  }
  function config(account: Merchant): Config {
    return {
      account: () => ({ ...account, operatorOrigins: origins }),
      exchange,
    };
  }
  return {
    methods,
    phonePattern,
    reference: (input: AttemptIdentity, method: string) =>
      reference(input, network.parse(method)),
    async stores(keys: Keys) {
      const res = await exchange(new URL(api + "/partner_api/stores"), {
        method: "GET",
        signal: AbortSignal.timeout(10000),
        headers: { "X-API-KEY": keys.apiKey, "X-API-KEY-ID": keys.apiKeyId },
      });
      if (!res.ok) {
        await res.body?.cancel();
        return res.status === 401
          ? ("credentials" as const)
          : res.status === 403
            ? ("stores_scope" as const)
            : ("provider" as const);
      }
      return z
        .array(store)
        .max(2000)
        .parse(await res.json());
    },
    async collect(account: Merchant, input: Dispatch) {
      const client = config(account);
      let rejected:
        "credentials" | "write_scope" | "invalid" | "disabled" | undefined;
      client.exchange = async (url, init) => {
        const res = await exchange(url, init);
        if (res.status === 401) rejected = "credentials";
        else if (res.status === 403) rejected = "write_scope";
        else if (res.status === 422) rejected = "invalid";
        else if (res.status === 400 || res.status === 503) {
          const error = await res
            .clone()
            .json()
            .catch(() => null);
          if (
            error?.id === "payment_method_disabled" ||
            error?.id === "pay_ins_disabled"
          )
            rejected = "disabled";
        }
        return res;
      };
      const result = await sendDirect(
        client,
        input,
        AbortSignal.timeout(12000),
      );
      return rejected
        ? { status: "rejected" as const, reason: rejected }
        : result;
    },
    async check(
      account: Merchant,
      input: AttemptIdentity,
      id: string,
      method: string,
    ) {
      const client = config(account);
      let retry = 60,
        reason = "unverified";
      client.exchange = async (url, init) => {
        const res = await exchange(url, init);
        retry = retryAfter(res);
        if (res.status === 401) reason = "credentials";
        if (res.status === 403) reason = "read_scope";
        if (res.status === 429) reason = "throttled";
        return res;
      };
      const result = await lookupDirect(
        client,
        input,
        AbortSignal.timeout(10000),
        id,
        network.parse(method),
      );
      return { result, retry, reason };
    },
  };
}
