import { createHmac } from "node:crypto";
import type { Account } from "./protocol";

export const merchants = ["demo", "second"] as const;
const stores: Record<(typeof merchants)[number], string> = {
  demo: "1b61e7ac-c692-41f7-94a0-2e66e172ad92",
  second: "61df3cc8-59ad-4090-96ab-b2e52d245b84",
};
export function loopback(origin: string) {
  const url = new URL(origin);
  if (
    url.origin !== origin ||
    url.hostname !== "127.0.0.1" ||
    url.protocol !== "http:" ||
    !url.port
  )
    throw Error("invalid_local_origin");
  return origin;
}
export function localAccount(
  tenant: string,
  browserOrigin: string,
  slot?: string,
): Account {
  const managed = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(tenant);
  if (
    process.env.PAYRAKO_ENV !== "sandbox" ||
    (!managed && tenant !== "demo" && tenant !== "second")
  )
    throw Error("unknown_sandbox_account");
  const secret =
    process.env[tenant !== "second" ? "SIGNING_KEY" : "SECOND_SIGNING_KEY"];
  if (!secret || secret.length < 32) throw Error("missing_configuration");
  const derive = (label: string) =>
    createHmac("sha256", secret)
      .update("payrako:jeko:emulator:" + (managed ? tenant + ":" : "") + label)
      .digest("hex");
  return {
    storeId: managed ? tenant : stores[tenant as keyof typeof stores],
    apiKeyId: managed
      ? slot
        ? tenant + "." + slot
        : tenant
      : derive("key-id"),
    apiKey: derive(slot ? "api:" + slot : "api"),
    webhookSecret: derive("webhook"),
    successUrl: "https://merchant.invalid/success",
    errorUrl: "https://merchant.invalid/error",
    operatorOrigins: {
      orange: browserOrigin,
      wave: browserOrigin,
      djamo: browserOrigin,
    },
  };
}
