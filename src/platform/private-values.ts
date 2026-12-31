import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
} from "node:crypto";
import { assert } from "../shared-kernel/rules";

function key(purpose: string) {
  const root = process.env.CHECKOUT_KEY;
  assert(root && root.length >= 32, "missing_configuration");
  return Buffer.from(
    hkdfSync("sha256", root, "payrako:sandbox:v1", purpose, 32),
  );
}
export function directFingerprint(value: unknown) {
  return createHmac("sha256", key("direct-fingerprint"))
    .update(JSON.stringify(value))
    .digest("hex");
}
// The checkout secret already has to be stable across the API and all workers.
// Bind ciphertext to its tenant and row so it cannot be transplanted.
export function seal(value: string, scope: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key("private-values"), iv);
  cipher.setAAD(Buffer.from(scope));
  const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64url");
}
export function open(value: string, scope: string) {
  const bytes = Buffer.from(value, "base64url");
  const decipher = createDecipheriv(
    "aes-256-gcm",
    key("private-values"),
    bytes.subarray(0, 12),
  );
  decipher.setAAD(Buffer.from(scope));
  decipher.setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([
    decipher.update(bytes.subarray(28)),
    decipher.final(),
  ]).toString("utf8");
}
