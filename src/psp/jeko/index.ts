import { randomBytes } from "node:crypto";
import type { SandboxAdapter } from "../../modules/connectors/public-api";
import { createJeko } from "./protocol";
import { localAccount, loopback } from "./local";

// Jèko has no public sandbox. The installed factory never reads live keys and the
// only network destinations here are the local fixture or the Compose service.
export default function jeko(): SandboxAdapter {
  const internal = process.env.PAYRAKO_JEKO_EMULATOR ?? "http://127.0.0.1:4619";
  if (internal !== "http://jeko-test:8080") loopback(internal);
  const browser = loopback(
    process.env.PAYRAKO_JEKO_BROWSER ?? "http://127.0.0.1:4619",
  );
  const exchange = (url: URL, init: RequestInit) =>
    fetch(internal + url.pathname, { ...init, redirect: "error" });
  // The simulator authenticates a fresh API credential for the same store. The independent
  // callback signature remains stable while in-flight payment notifications arrive.
  return {
    ...createJeko({
      account: (tenant) => localAccount(tenant, browser),
      exchange,
    }),
    credentials: {
      fields: [],
      provision(tenant) {
        const { apiKeyId, apiKey } = localAccount(
          tenant,
          browser,
          randomBytes(16).toString("hex"),
        );
        return { apiKeyId, apiKey };
      },
      validate(tenant, values) {
        const slot = values.apiKeyId?.split(".")[1];
        if (
          !slot ||
          !/^[a-f0-9]{32}$/.test(slot) ||
          Object.keys(values).length !== 2
        )
          throw Error("invalid_emulator_account");
        const expected = localAccount(tenant, browser, slot);
        if (
          values.apiKeyId !== expected.apiKeyId ||
          values.apiKey !== expected.apiKey
        )
          throw Error("invalid_emulator_account");
      },
      bind(tenant, { apiKey, apiKeyId }) {
        return createJeko({
          exchange,
          account: (id) => {
            if (id !== tenant) throw Error("invalid_emulator_account");
            return { ...localAccount(id, browser), apiKey, apiKeyId };
          },
        });
      },
    },
  };
}
