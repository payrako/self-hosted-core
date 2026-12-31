import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { senders } from "../dist/modules/notifications/infrastructure/providers.js";
import { content } from "../dist/modules/notifications/domain/message.js";
import { resolveAttempt } from "../dist/modules/notifications/domain/channel.js";
const key = () => randomBytes(24).toString("hex");
const account = "AC" + key().slice(0, 32),
  keyId = "SK" + key().slice(0, 32);
for (const [medium, provider, endpoint] of [
  ["email", "resend", "https://api.resend.com/emails"],
  ["email", "brevo", "https://api.brevo.com/v3/smtp/email"],
  [
    "sms",
    "twilio",
    "https://api.twilio.com/2010-04-01/Accounts/" + account + "/Messages.json",
  ],
  ["sms", "djosend", "https://api.djosend.com/api/v1/messages"],
  ["sms", "brevo", "https://api.brevo.com/v3/transactionalSMS/send"],
])
  test(
    "notification adapter " +
      provider +
      " " +
      medium +
      " uses the expected endpoint, encoding and acceptance proof",
    async () => {
      const phone = "+12025550111",
        secret = key(),
        recipient = medium === "email" ? "operator@example.org" : phone;
      const sender =
        medium === "email"
          ? "billing@example.org"
          : provider === "twilio"
            ? "+12025550119"
            : provider === "djosend"
              ? randomUUID()
              : "Payrako";
      const message = content({ purpose: "test", locale: "fr" });
      const id = randomUUID();
      const job = {
        medium,
        provider,
        material: { account, keyId, recipient, sender, secret },
        message,
        id,
      };
      let called = false;
      const registry = senders(async (url, init) => {
        called = true;
        assert.equal(url, endpoint);
        assert.equal(init.method, "POST");
        assert.equal(init.redirect, "error");
        assert.ok(init.signal);
        assert.ok(!init.body.includes(secret));
        if (provider === "twilio") {
          assert.equal(
            init.headers.Authorization,
            "Basic " + Buffer.from(keyId + ":" + secret).toString("base64"),
          );
          assert.deepEqual(Object.fromEntries(new URLSearchParams(init.body)), {
            From: sender,
            To: phone,
            Body: message.text,
          });
          return Response.json(
            { sid: "SM" + key().slice(0, 32), status: "queued" },
            { status: 201 },
          );
        }
        const body = JSON.parse(init.body);
        if (provider === "djosend") {
          assert.equal(init.headers["x-api-key"], secret);
          assert.equal(init.headers["Idempotency-Key"], "payrako-" + id);
          assert.deepEqual(body, {
            channel: "sms",
            to: phone,
            body: message.text,
            senderNameId: sender,
          });
          return Response.json(
            {
              success: true,
              data: { id: randomUUID(), channel: "sms", status: "queued" },
            },
            { status: 202 },
          );
        }
        if (provider === "resend") {
          assert.equal(init.headers.Authorization, "Bearer " + secret);
          assert.equal(init.headers["Idempotency-Key"], "payrako/" + id);
          assert.deepEqual(body, {
            from: sender,
            to: [recipient],
            subject: message.subject,
            text: message.text,
          });
          return Response.json({ id: randomUUID() });
        }
        assert.equal(init.headers["api-key"], secret);
        assert.deepEqual(
          body,
          medium === "email"
            ? {
                sender: { email: sender },
                to: [{ email: recipient }],
                subject: message.subject,
                textContent: message.text,
              }
            : {
                sender,
                recipient: phone.slice(1),
                content: message.text,
                type: "transactional",
              },
        );
        return Response.json({ messageId: 12345 }, { status: 201 });
      });
      const accepted = await registry(medium, provider).send(job);
      assert.equal(accepted.kind, "accepted");
      assert.ok(accepted.reference);
      assert.ok(called);
      assert.equal(
        await senders(async () => Response.json({}))(medium, provider).send(
          job,
        ),
        "unknown",
      );
    },
  );
test("notification retry policy holds ambiguous outcomes and rejects unsupported channels", () => {
  assert.equal(resolveAttempt("unknown", false, 1).state, "uncertain");
  assert.equal(resolveAttempt("provider", true, 5).state, "uncertain");
  assert.equal(
    resolveAttempt({ kind: "throttled", retryAfter: 0 }, false, 1).state,
    "queued",
  );
  assert.throws(() => senders()("email", "djosend"));
  assert.equal(resolveAttempt("rejected", true, 1).state, "failed");
  assert.throws(() => senders()("sms", "resend"));
});
test("notification templates exclude private fields in both languages", () => {
  for (const locale of ["fr", "en"])
    for (const action of [
      "opened",
      "reopened",
      "changed",
      "reminder",
      "escalated",
      "accept",
      "reopen",
      "resolved",
    ]) {
      const id = randomUUID();
      const result = content({
        locale,
        purpose: "case",
        action,
        kind: "receipt",
        severity: "critical",
        caseId: id,
        note: "private note",
        reference: "private reference",
      });
      assert.ok(result.text.includes(id));
      assert.ok(!JSON.stringify(result).includes("private"));
      assert.ok(result.text.length <= 160);
    }
});

test("Djosend honors Retry-After and requires an unambiguous SMS acknowledgement", async () => {
  const job = {
    id: randomUUID(),
    material: { secret: key(), recipient: "+2250700000000", sender: "" },
    message: content({ purpose: "test", locale: "en" }),
  };
  const send = (body, status) =>
    senders(async () =>
      Response.json(body, { status, headers: { "Retry-After": "90" } }),
    )("sms", "djosend").send(job);
  const limited = await send({}, 429);
  assert.equal(limited.kind, "throttled");
  const retry = resolveAttempt(limited, false, 1);
  assert.ok(retry.delay > 90 && retry.delay <= 95);
  assert.equal(resolveAttempt(limited, false, 5).state, "failed");
  const data = { id: randomUUID(), channel: "sms", status: "queued" };
  for (const invalid of [
    { success: false, data },
    { success: true, data: { ...data, status: "failed" } },
    { success: true, data: { ...data, channel: "email" } },
    { success: true, data: { ...data, id: null } },
  ]) {
    assert.equal(await send(invalid, 202), "unknown");
  }
  assert.equal(await send({ success: true, data }, 200), "unknown");
  assert.equal(await send({}, 403), "credentials");
  assert.equal(await send({}, 400), "rejected");
  assert.equal(
    resolveAttempt(await send({}, 503), false, 1).state,
    "uncertain",
  );
});
