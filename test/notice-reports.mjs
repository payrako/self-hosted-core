import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import {
  assess,
  observations,
  validateSecret,
} from "../dist/modules/notifications/domain/delivery.js";
import {
  publicOrigin,
  messageKey,
} from "../dist/modules/notifications/infrastructure/receipts.js";
import { authenticate } from "../dist/modules/notifications/infrastructure/authenticate.js";

test("delivery evidence is commutative and idempotent for every combination of statuses", () => {
  for (let bits = 0; bits < 2 ** observations.length; bits++) {
    const facts = observations.filter((s, n) => bits & (1 << n));
    assert.equal(assess(facts), assess([...facts].reverse()));
    assert.equal(assess(facts), assess([...facts, ...facts]));
  }
  assert.equal(assess([]), "waiting");
  assert.equal(assess(["sent", "delayed"]), "delayed");
  assert.equal(assess(["delivered", "delayed", "sent"]), "delivered");
  assert.equal(assess(["bounced", "delivered"]), "conflict");
  assert.equal(assess(["delivered", "complained"]), "complained");
});

test("Twilio requires an operator HTTPS origin, independent from request metadata", () => {
  assert.equal(publicOrigin(""), "");
  assert.equal(
    publicOrigin("https://console.example.org/"),
    "https://console.example.org",
  );
  for (const input of [
    "http://console.example.org",
    "https://example.org?a=1",
    "https://console.example.org/base",
    "https://example.org:8888",
    "https://user@example.org",
    "https://example.org/#invalid",
  ])
    assert.throws(() => publicOrigin(input));
  assert.throws(() =>
    validateSecret("twilio", randomBytes(16).toString("hex"), ""),
  );
  assert.throws(() =>
    validateSecret("brevo", randomBytes(8).toString("hex"), ""),
  );
});

test("Brevo distinguishes permanent bounces and delays and normalizes the relay identifier only for its own messages", () => {
  const secret = randomBytes(32).toString("hex"),
    id = randomUUID() + "@relay.example";
  const target = { secret, medium: "email" };
  const req = (event) => ({
    provider: "brevo",
    headers: { authorization: "Bearer " + secret },
    contentType: "application/json",
    raw: Buffer.from(JSON.stringify({ event, "message-id": id })),
  });
  assert.equal(authenticate(req("soft_bounce"), target).status, "delayed");
  assert.equal(authenticate(req("hard_bounce"), target).status, "bounced");
  assert.equal(authenticate(req("opened"), target), undefined);
  assert.equal(messageKey("brevo", id), messageKey("brevo", "<" + id + ">"));
  assert.notEqual(
    messageKey("resend", id),
    messageKey("resend", "<" + id + ">"),
  );
  assert.throws(() =>
    authenticate({ ...req("delivered"), raw: Buffer.alloc(65537) }, target),
  );
  assert.throws(() =>
    authenticate({ ...req("delivered"), contentType: "text/plain" }, target),
  );
});
