import type { Principal } from "../domain/principal";
import { createHmac, timingSafeEqual } from "node:crypto";
import { assert } from "../../../shared-kernel/rules";
export function required(key: string) {
  const value = process.env[key];
  assert(value && value.length >= 32, "missing_configuration");
  return value;
}
export function equal(a: string, b: string) {
  const x = Buffer.from(a),
    y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
export function checkConfig() {
  assert(process.env.PAYRAKO_ENV === "sandbox", "sandbox_only");
  const keys = [
    "API_KEY",
    "SECOND_KEY",
    "AUDITOR_KEY",
    "SIGNING_KEY",
    "SECOND_SIGNING_KEY",
    "CHECKOUT_KEY",
  ].map(required);
  assert(new Set(keys).size === keys.length, "key_reuse");
}
export function authenticate(header: string | undefined): Principal {
  const key = header?.startsWith("Bearer ") ? header.slice(7) : "";
  if (equal(required("API_KEY"), key))
    return { tenant: "demo", actor: "merchant" };
  if (equal(required("SECOND_KEY"), key))
    return { tenant: "second", actor: "merchant" };
  if (equal(required("AUDITOR_KEY"), key))
    return { tenant: "demo", actor: "approver" };
  assert(false, "unauthorized");
}
export function mac(secret: string, message: string) {
  return createHmac("sha256", secret).update(message).digest("hex");
}
export function signingKey(tenant: string) {
  if (/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(tenant))
    return mac(required("SIGNING_KEY"), "payrako:tenant:" + tenant);
  assert(["demo", "second"].includes(tenant), "unknown_tenant");
  return required(tenant === "demo" ? "SIGNING_KEY" : "SECOND_SIGNING_KEY");
}
export function signed(tenant: string, body: string, time = Date.now()) {
  return time + "." + mac(signingKey(tenant), time + "." + body);
}
export function verify(tenant: string, body: string, signature: string) {
  const time = Number(signature.split(".")[0]);
  assert(
    Number.isSafeInteger(time) &&
      Math.abs(Date.now() - time) < 300000 &&
      equal(signed(tenant, body, time), signature),
    "invalid_signature",
  );
}
export function link(tenant: string, id: string) {
  return [tenant, id, mac(required("CHECKOUT_KEY"), tenant + "." + id)].join(
    ".",
  );
}
export function decode(value: string) {
  const [tenant, id] = value.split(".");
  assert(equal(link(tenant, id), value), "invalid_link");
  return { tenant, id };
}
