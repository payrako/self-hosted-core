import { test } from "node:test";
import assert from "node:assert/strict";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

test("the CLI protects existing sources, rejects paths and generates a reproducible manifest", (t) => {
  // Keep the fixture below dist so Node can resolve the project's locked Prettier.
  const cwd = mkdtempSync(join("dist", "connector-test-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const source of [
    "src/modules/connectors/application/names.ts",
    "src/psp",
    "scripts",
  ]) {
    cpSync(source, join(cwd, source), { recursive: true });
  }
  const run = (...args) =>
    spawnSync(process.execPath, ["scripts/connectors.mjs", ...args], {
      cwd,
      encoding: "utf8",
    });
  const read = (path) => readFileSync(join(cwd, "src/psp", path), "utf8");
  for (const id of ["../other", "stripe", "atlas", "constructor"])
    assert.match(run("new", id).stderr, /Invalid or reserved/);
  const original = read("cobalt/index.ts");
  assert.equal(run("new", "example-test-pay").status, 0);
  const manifest = read("installed.ts");
  assert.match(manifest, /example-test-pay\/index/);
  const created = read("example-test-pay/index.ts");
  assert.match(created, /mode: "simulation"/);
  assert.match(created, /id: "example-test-pay"/);
  assert.notEqual(run("new", "example-test-pay").status, 0);
  assert.equal(read("example-test-pay/index.ts"), created);
  assert.equal(read("cobalt/index.ts"), original);
  writeFileSync(join(cwd, "src/psp/installed.ts"), "stale");
  assert.notEqual(run("verify").status, 0);
  assert.equal(run("sync").status, 0);
  assert.equal(read("installed.ts"), manifest);
  assert.equal(run("verify").status, 0);
});
test("the bundled example passes the standalone contract check", () => {
  const result = spawnSync(
    process.execPath,
    ["scripts/connectors.mjs", "check", "cobalt"],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Connector contract OK cobalt simulation/);
});
