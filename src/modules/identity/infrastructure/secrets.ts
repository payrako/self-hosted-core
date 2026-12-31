import {
  argon2,
  randomBytes,
  randomInt,
  createHash,
  createHmac,
  timingSafeEqual,
} from "node:crypto";
import { TOTP, Secret } from "otpauth";
import { open, seal } from "../../../platform/private-values";
import { required } from "./sandbox";
import type { Secrets } from "../application/ports";

const prefix = "argon2id-v1";
const hash = (value: string, salt: Buffer) =>
  new Promise<Buffer>((resolve, reject) =>
    argon2(
      "argon2id",
      {
        message: value,
        nonce: salt,
        memory: 32768,
        passes: 3,
        parallelism: 1,
        tagLength: 32,
      },
      (error, key) => (error ? reject(error) : resolve(key)),
    ),
  );
const authenticator = (secret: Secret, label = "Payrako") =>
  new TOTP({
    issuer: "Payrako",
    label,
    secret,
    period: 30,
    digits: 6,
    algorithm: "SHA1",
  });
export const secrets: Secrets = {
  async password(value) {
    const salt = randomBytes(16);
    return [
      prefix,
      salt.toString("base64url"),
      (await hash(value, salt)).toString("base64url"),
    ].join(".");
  },
  async matches(value, saved) {
    const [version, salt, key] = saved?.split(".") ?? [];
    const derived = await hash(
      value,
      salt ? Buffer.from(salt, "base64url") : randomBytes(16),
    );
    const expected = Buffer.from(key ?? "", "base64url");
    return (
      version === prefix &&
      expected.length === derived.length &&
      timingSafeEqual(expected, derived)
    );
  },
  token: () => "usr_" + randomBytes(32).toString("base64url"),
  digest: (value) => createHash("sha256").update(value).digest("hex"),
  challenge: () => randomInt(10000000, 100000000).toString(),
  enroll(email) {
    const secret = new Secret({ size: 20 });
    return {
      secret: secret.base32,
      uri: authenticator(secret, email).toString(),
    };
  },
  codes: () => Array.from({ length: 8 }, () => randomBytes(8).toString("hex")),
  step(secret, token) {
    if (!/^\d{6}$/.test(token)) return;
    const timestamp = Date.now();
    const delta = authenticator(Secret.fromBase32(secret)).validate({
      token,
      timestamp,
      window: 1,
    });
    return delta === null ? undefined : Math.floor(timestamp / 30000) + delta;
  },
  seal,
  open,
};
export const privateDigest = (key: string) =>
  createHmac("sha256", required("CHECKOUT_KEY"))
    .update("access:v1:" + key)
    .digest("hex");
