const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { existsSync } = require("node:fs");
const { resolve } = require("node:path");
const baseline = process.env.CORE_BASELINE_DIST;
assert(baseline, "Set CORE_BASELINE_DIST to a compiled Payrako sandbox");
assert(
  process.env.PAYRAKO_ENV === "sandbox" && process.env.DATABASE_URL,
  "Use the disposable test database and test keys",
);
const old = (name) => require(resolve(baseline, name + ".js"));
const current = (name) => require("../dist/" + name + ".js");
const schema = "versions_" + randomUUID().replaceAll("-", "");
const modular = existsSync(resolve(baseline, "bootstrap/wiring.js"));
const pools = [
  old(modular ? "platform/postgres" : "db"),
  current("platform/postgres"),
];
const jobs = current("bootstrap/wiring").services();
const priorServices = modular && old("bootstrap/wiring").services();
const prev = priorServices
  ? {
      processNext: () => priorServices.execution.processNext(),
      reconcile: (age) => priorServices.reconciliation.reconcile(age),
    }
  : old("simulator");
const apps = [];
let readCount = 0;
const call = async (index, path, body, key = randomUUID(), method) => {
  const response = await fetch((await apps[index].getUrl()) + path, {
    method: method || (body ? "POST" : "GET"),
    headers: {
      "content-type": "application/json",
      "idempotency-key": key,
      authorization: "Bearer " + process.env.API_KEY,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const result = await response.json();
  assert.equal(
    response.ok,
    true,
    path + " " + response.status + " " + result.code,
  );
  return result;
};
const read = async (path) => {
  const [a, b] = await Promise.all([call(0, path), call(1, path)]);
  assert.deepEqual(a, b, path);
  readCount++;
  return b;
};
async function run() {
  for (const { pool } of pools)
    pool.options.options = "-c search_path=" + schema;
  await pools[0].pool.query("CREATE SCHEMA " + schema);
  await pools[0].migrate();
  await pools[1].migrate();
  apps.push(await old("main").start(0));
  apps.push(await current("main").start(0));
  const payment = { kind: "payment", currency: "EUR", amount: 511 };
  const create = async (source, body) => {
    const key = randomUUID();
    const first = await call(source, "/v1/operations", body, key);
    const replay = await call(1 - source, "/v1/operations", body, key);
    assert.deepEqual(replay, first);
    return first.id;
  };
  const rule = (await read("/v1/rules")).policy;
  const change = await call(0, "/v1/rules", {
    policy: { ...rule, strategy: "weighted", atlasWeight: 90 },
    expected: 1,
  });
  assert.equal(change.version, 2);
  const id = await create(0, {
    ...payment,
    capture: "manual",
    boundTo: "boreal",
  });
  await jobs.execution.processNext();
  assert.equal((await read("/v1/operations/" + id)).state, "authorized");
  const cap = await create(1, {
    ...payment,
    parent: id,
    kind: "capture",
    amount: 351,
  });
  await prev.processNext();
  const cancel = await create(0, {
    ...payment,
    parent: id,
    kind: "cancel",
    amount: 160,
  });
  await jobs.execution.processNext();
  assert.equal((await read("/v1/operations/" + cancel)).state, "succeeded");
  assert.equal((await read("/v1/operations/" + id)).state, "canceled");
  const refund = await create(1, {
    ...payment,
    parent: cap,
    kind: "refund",
    amount: 230,
  });
  await prev.processNext();
  assert.equal(
    (await read("/v1/operations/" + refund)).attempts[0].provider,
    "boreal",
  );
  for (const first of [0, 1]) {
    const lost = await create(first, { ...payment, scenario: "timeout" });
    if (first === 0) {
      await prev.processNext();
      await jobs.reconciliation.reconcile(0);
    } else {
      await jobs.execution.processNext();
      await prev.reconcile(0);
    }
    const done = await read("/v1/operations/" + lost);
    assert.equal(done.state, "succeeded");
    assert.equal(done.attempts.length, 1);
    const action = await create(first, { ...payment, scenario: "action" });
    const token = (await read("/v1/operations/" + action)).link;
    await read("/checkout/" + token);
    await call(1 - first, "/checkout/" + token, {});
    if (first === 0) await jobs.execution.processNext();
    else await prev.processNext();
    assert.equal((await read("/v1/operations/" + action)).state, "succeeded");
  }
  const split = await create(0, {
    ...payment,
    kind: "split",
    beneficiaries: ["sim_1", "sim_2", "sim_3"],
  });
  await jobs.execution.processNext();
  const back = await create(1, {
    ...payment,
    kind: "refund",
    amount: 300,
    parent: split,
  });
  await prev.processNext();
  assert.deepEqual((await read("/v1/operations/" + back)).split, [171, 129, 0]);
  const sub = {
    amount: 200,
    currency: "JPY",
    mandate: "sim_contract",
    timezone: "UTC",
    first: new Date().toISOString(),
    periodDays: 5,
  };
  const subKey = randomUUID();
  const row = await call(0, "/v1/schedules", sub, subKey);
  assert.deepEqual(await call(1, "/v1/schedules", sub, subKey), row);
  await jobs.subscriptions.tick();
  await prev.processNext();
  await call(
    1,
    "/v1/schedules/" + row.id,
    { status: "revoked" },
    randomUUID(),
    "PATCH",
  );
  for (const path of [
    "/health",
    "/v1/accounts",
    "/v1/analytics",
    "/v1/capabilities",
    "/v1/metrics",
    "/v1/activity",
    "/v1/operations",
    "/v1/operations?currency=EUR&kind=payment&limit=2",
    "/v1/rules",
  ])
    await read(path);
  for (const strategy of [
    "priority",
    "cost",
    "weighted",
    "success",
    "latency",
  ]) {
    const input = {
      key: "preserve-routing",
      policy: { ...rule, strategy },
      request: payment,
    };
    assert.deepEqual(
      await call(0, "/v1/simulate", input),
      await call(1, "/v1/simulate", input),
    );
  }
  const counts = (
    await pools[1].pool.query(
      "SELECT count(*) AS operations,count(distinct id) AS ids,count(*) FILTER(WHERE state IN ('processing','unknown','queued')) pending FROM operations",
    )
  ).rows[0];
  assert.equal(counts.operations, counts.ids);
  assert.equal(counts.pending, "0");
  console.log(
    "Bidirectional compatibility OK",
    readCount,
    "equal reads, 5 routing strategies,",
    counts.operations,
    "unique operations, 0 pending",
  );
}
run()
  .catch((error) => {
    console.error(
      "Upgrade check failed",
      error.code ?? error.name,
      error.stack
        ?.split("\n")
        .filter((line) => line.includes("upgrade.cjs"))
        .slice(0, 3),
    );
    process.exitCode = 1;
  })
  .finally(async () => {
    for (const app of apps) await app.close();
    await pools[0].pool.query("DROP SCHEMA " + schema + " CASCADE");
    for (const { pool } of pools) await pool.end();
  });
