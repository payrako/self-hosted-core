import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { assert, Problem } from "../../../shared-kernel/rules";
import type { Material, Context, Envelope } from "../domain/policy";

function encrypt(key: Buffer, plain: Buffer, aad: Buffer) {
  const iv = randomBytes(12);
  const aes = createCipheriv("aes-256-gcm", key, iv);
  aes.setAAD(aad);
  const data = Buffer.concat([aes.update(plain), aes.final()]);
  return Buffer.concat([iv, aes.getAuthTag(), data]).toString("base64url");
}
function decrypt(key: Buffer, encoded: string, aad: Buffer) {
  const bytes = Buffer.from(encoded, "base64url");
  assert(
    bytes.toString("base64url") === encoded && bytes.length > 28,
    "vault_unavailable",
  );
  const aes = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
  aes.setAuthTag(bytes.subarray(12, 28));
  aes.setAAD(aad);
  return Buffer.concat([aes.update(bytes.subarray(28)), aes.final()]);
}
const aad = (
  environment: string,
  { tenant, provider, version }: Context,
  slot: string,
) =>
  Buffer.from(
    JSON.stringify([
      "payrako:psp:v1",
      environment,
      tenant,
      provider,
      version,
      slot,
    ]),
  );
// Only the local infrastructure adapter sees the keyring. The first ID is the active wrapping key.
export function keyring(
  input: string,
  environment: "sandbox" | "live" = "sandbox",
) {
  const keys = new Map<string, Buffer>();
  const existing = [
    "API_KEY",
    "SECOND_KEY",
    "AUDITOR_KEY",
    "CHECKOUT_KEY",
    "SIGNING_KEY",
    "SECOND_SIGNING_KEY",
  ].map((n) => process.env[n]?.toLowerCase());
  if (input)
    for (const item of input.split(",")) {
      const match = /^([a-zA-Z0-9_-]{1,32}):([0-9a-f]{64})$/.exec(item);
      assert(
        match &&
          !keys.has(match[1]) &&
          !existing.includes(match[2]) &&
          !/^0+$/.test(match[2]),
        "invalid_vault_configuration",
      );
      existing.push(match[2]);
      keys.set(match[1], Buffer.from(match[2], "hex"));
    }
  const active = keys.keys().next().value;
  function wrap(context: Context, dataKey: Buffer) {
    assert(active, "vault_unavailable");
    return {
      keyId: active,
      wrappedKey: encrypt(
        keys.get(active)!,
        dataKey,
        aad(environment, context, "wrap:" + active),
      ),
    };
  }
  function unlocked<T>(
    context: Context,
    record: Envelope,
    read: (dataKey: Buffer, plain: Buffer) => T,
  ) {
    let dataKey: Buffer | undefined, plain: Buffer | undefined;
    try {
      const key = keys.get(record.keyId);
      assert(key, "vault_unavailable");
      dataKey = decrypt(
        key,
        record.wrappedKey,
        aad(environment, context, "wrap:" + record.keyId),
      );
      plain = decrypt(
        dataKey,
        record.ciphertext,
        aad(environment, context, "data"),
      );
      return read(dataKey, plain);
    } catch {
      throw new Problem("vault_unavailable");
    } finally {
      dataKey?.fill(0);
      plain?.fill(0);
    }
  }
  return {
    active,
    available: () => Boolean(active),
    seal(context: Context, values: Material): Envelope {
      const dataKey = randomBytes(32),
        plain = Buffer.from(JSON.stringify(values));
      try {
        return {
          ...wrap(context, dataKey),
          ciphertext: encrypt(
            dataKey,
            plain,
            aad(environment, context, "data"),
          ),
        };
      } finally {
        dataKey.fill(0);
        plain.fill(0);
      }
    },
    open: (context: Context, record: Envelope): Material =>
      unlocked(context, record, (_, plain) =>
        JSON.parse(plain.toString("utf8")),
      ),
    rewrap: (context: Context, record: Envelope) =>
      unlocked(context, record, (key) => wrap(context, key)),
  };
}
export function loadVault() {
  const file = process.env.PAYRAKO_VAULT_FILE;
  assert(
    !(file && process.env.PAYRAKO_VAULT_KEYS),
    "invalid_vault_configuration",
  );
  return keyring(
    file
      ? readFileSync(file, "utf8").trim()
      : (process.env.PAYRAKO_VAULT_KEYS ?? ""),
  );
}
