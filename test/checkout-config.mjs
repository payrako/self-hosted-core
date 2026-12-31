import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { checkoutConfig } from "../dist/bootstrap/checkout.js";
import { links } from "../dist/modules/checkout/infrastructure/links.js";
test("checkout ingress is opt-in and signing keys and return targets are isolated", () => {
  const tenant = randomUUID(),
    id = randomUUID();
  const k = randomBytes(32).toString("hex");
  const intent = randomBytes(32).toString("hex");
  const before = { ...process.env };
  try {
    for (const name of ["ORIGIN", "SIGNING_KEY", "RETURNS"])
      delete process.env["PAYRAKO_CHECKOUT_" + name];
    assert.equal(checkoutConfig(intent).origin, "");
    process.env.PAYRAKO_CHECKOUT_ORIGIN = "https://pay.example.org";
    assert.throws(() => checkoutConfig(intent));
    process.env.PAYRAKO_CHECKOUT_SIGNING_KEY = k;
    assert.throws(() => checkoutConfig(k));
    for (const bad of [
      "http://shop.example.org",
      "https://shop.example.org?return=any",
      "https://name@shop.example.org",
    ]) {
      process.env.PAYRAKO_CHECKOUT_RETURNS = JSON.stringify({ [tenant]: bad });
      assert.throws(() => checkoutConfig(intent));
    }
    const store = "https://shop.example.org/thanks";
    process.env.PAYRAKO_CHECKOUT_RETURNS = JSON.stringify({ [tenant]: store });
    const config = checkoutConfig(intent);
    assert.equal(config.urls[tenant], store);
    const signer = links(config.origin, config.secret);
    const url = new URL(signer.link(id));
    assert.equal(url.search, "");
    assert.equal(url.pathname, "/pay");
    const proof = url.hash.slice(1);
    assert.equal(signer.verify(proof), id);
    assert.throws(() => signer.verify(proof.replace(id, randomUUID())));
    assert.throws(() => links("https://other.example.org", k).verify(proof));
    assert.throws(() => links(config.origin, intent).verify(proof));
    process.env.PAYRAKO_CHECKOUT_ORIGIN = "http://pay.example.org";
    assert.throws(() => checkoutConfig(intent));
  } finally {
    process.env = before;
  }
});
