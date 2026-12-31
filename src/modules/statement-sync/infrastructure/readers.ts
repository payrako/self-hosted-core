import { createHash } from "node:crypto";
import { z } from "zod";
import { assert } from "../../../shared-kernel/rules";
import { hosts, type Setup, type Driver } from "../domain/source";
import type { Connection, ReadSource } from "../application/ports";
import {
  reader,
  outbound,
  endpoint,
  json,
  type Get,
  type Transport,
} from "./http";
import { qonto } from "./qonto";
import { stripe } from "./stripe";

export function configure(setup: Setup): Connection {
  const origin = "next" in setup ? setup.next : Date.parse(setup.since) / 1000;
  assert(
    Number.isSafeInteger(origin) &&
      origin > 0 &&
      ("next" in setup || origin <= Date.now() / 1000),
    "sync_sequence",
  );
  const account =
    "store" in setup
      ? {
          provider:
            setup.driver === "payout_feed" ? setup.provider : setup.driver,
          store: setup.store,
        }
      : null;
  const host =
    "endpoint" in setup
      ? endpoint(setup.endpoint).hostname
      : hosts[setup.driver];
  const keys: Record<string, string> = { secret: setup.secret };
  if ("endpoint" in setup) keys.endpoint = setup.endpoint;
  if (setup.driver === "qonto") {
    keys.login = setup.login;
    keys.account = setup.account.toLowerCase();
  }
  if (setup.driver === "adyen")
    assert(
      /^[A-Za-z0-9_.-]+$/.test(setup.store) &&
        ![".", ".."].includes(setup.store),
      "sync_account",
    );
  const binding = createHash("sha256")
    .update(
      JSON.stringify([setup.driver, account, keys.account, keys.endpoint]),
    )
    .digest("hex");
  return { host, origin, keys, binding, account };
}
const feed =
  (get: Get): ReadSource =>
  async ({ source }, keys) => {
    const url = endpoint(keys.endpoint);
    url.searchParams.set("sequence", String(source.position));
    const body = await get(
      url,
      { Authorization: "Bearer " + keys.secret, Accept: "application/json" },
      204,
    );
    if (body === null) return { waiting: true, next: source.position };
    const { sequence, csv } = z
      .strictObject({ sequence: z.int(), csv: z.string() })
      .parse(json(body));
    assert(sequence === source.position, "sync_sequence");
    assert(Buffer.byteLength(csv) <= 262144, "sync_large");
    return {
      statement:
        source.driver === "bank_feed"
          ? { source: "bank", csv }
          : {
              source: "standard",
              provider: source.provider!,
              store: source.store!,
              csv,
            },
      next: source.position + 1,
      more: true,
    };
  };
const adyen =
  (get: Get): ReadSource =>
  async ({ source }, keys) => {
    const path =
      "/reports/download/MerchantAccount/" +
      encodeURIComponent(source.store!) +
      "/settlement_detail_report_batch_" +
      source.position +
      ".csv";
    const csv = await get(
      new URL(path, "https://ca-live.adyen.com"),
      { "X-API-Key": keys.secret, Accept: "text/csv" },
      404,
    );
    if (csv === null) return { waiting: true, next: source.position };
    assert(Buffer.byteLength(csv) <= 262144, "sync_large");
    return {
      statement: {
        source: "adyen",
        provider: "adyen",
        store: source.store!,
        csv,
      },
      next: source.position + 1,
      more: true,
    };
  };
const adapters: Record<Driver, (get: Get) => ReadSource> = {
  stripe,
  qonto,
  adyen,
  bank_feed: feed,
  payout_feed: feed,
};
export function readers(transport: Transport = outbound()): ReadSource {
  return async (job, keys) => {
    const { driver, host } = job.source;
    try {
      return await adapters[driver](reader(transport, host))(job, keys);
    } catch (err) {
      assert(!(err instanceof z.ZodError), "sync_format");
      throw err;
    }
  };
}
