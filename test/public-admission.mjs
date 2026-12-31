import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { admission } from "../dist/bootstrap/merchant-api.js";
import { LiveController } from "../dist/modules/live-collections/presentation/controller.js";

test("public merchants need approval in addition to machine grants", () => {
  const env = { ...process.env };
  try {
    const a = randomUUID(),
      b = randomUUID();
    process.env.PAYRAKO_PUBLIC = "1";
    process.env.PAYRAKO_API_MERCHANTS = [a, b].join(",");
    process.env.PAYRAKO_API_INTENT_KEY = randomBytes(32).toString("hex");
    delete process.env.PAYRAKO_COLLECTION_MERCHANTS;
    assert.equal(admission().collections(a), false);
    assert.equal(admission().enabled(a), false);
    process.env.PAYRAKO_COLLECTION_MERCHANTS = a;
    assert.equal(admission().collections(a), true);
    assert.equal(admission().enabled(a), true);
    assert.equal(admission().enabled(b), false);
    process.env.PAYRAKO_COLLECTION_MERCHANTS = "*";
    assert.throws(() => admission());
  } finally {
    process.env = env;
  }
});
test("manual and routed drafts and confirmations require approval, vault verification remains available", async () => {
  const tenant = randomUUID();
  let verified = false;
  const controller = new LiveController(
    {},
    {},
    {
      for: () => ({
        scope: () => ({ tenant }),
        verify: async () => {
          verified = true;
        },
      }),
      requireApproval(id) {
        assert.equal(id, tenant);
        throw Error("forbidden");
      },
    },
    {
      current: () => ({ tenant }),
      limit: async () => {},
      confirm: async () => {},
    },
  );
  const order = { amount: 100, currency: "EUR", orderId: "order-1" };
  const confirm = {
    action: "confirm",
    ticket: randomUUID(),
    consent: true,
    password: "test",
  };
  for (const command of [{ action: "prepare", version: 1, order }, confirm])
    await assert.rejects(controller.route(command), /forbidden/);
  for (const command of [
    { action: "prepare", version: 1, ...order, method: "hosted" },
    confirm,
  ])
    await assert.rejects(controller.execute("stripe", command), /forbidden/);
  await controller.execute("stripe", {
    action: "verify",
    version: 1,
    password: "test",
  });
  assert.ok(verified);
});
