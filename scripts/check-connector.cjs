const assert = require("node:assert/strict");
const { catalog } = require("../dist/psp");
const { Policy, Command, Outcome } = require("../dist/transport/v1/schemas");
const { randomUUID } = require("node:crypto");
const id = process.argv[2],
  adapter = catalog.connector(id);
const { operations, currencies, mode } = adapter;
const policy = Policy.parse({
  schema: 1,
  strategy: "priority",
  order: [id],
  fallback: false,
});
assert.equal(policy.order[0], id);
Outcome.parse({
  provider: id,
  eventId: randomUUID(),
  attempt: randomUUID(),
  outcome: "succeeded",
});
const direct = catalog.direct[id];
if (operations.includes("payment") && !direct)
  Command.parse({
    kind: "payment",
    boundTo: id,
    currency: currencies[0],
    amount: 100,
  });
for (const kind of operations)
  for (const currency of currencies)
    assert(
      catalog.supports(id, {
        kind,
        currency,
        ...(kind === "payment" && direct
          ? { boundTo: id, direct: { paymentMethod: direct.methods[0] } }
          : {}),
      }),
    );
console.log(
  "Connector contract OK",
  id,
  mode,
  operations.join(", "),
  currencies.join(", "),
);
console.log("Local validation only. No provider call was made.");
