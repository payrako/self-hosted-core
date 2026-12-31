import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import {
  liveReceiver,
  publicAddress,
} from "../dist/modules/webhooks/infrastructure/live-http.js";
test("live HTTPS delivery denies mixed DNS results, IP literals, nonpublic ranges and redirects", async () => {
  for (const ip of [
    "127.0.0.1",
    "10.2.3.4",
    "169.254.169.254",
    "192.168.56.2",
    "0.0.0.0",
    "100.64.1.1",
    "192.0.2.1",
    "198.18.1.1",
    "::1",
    "::ffff:127.0.0.1",
    "fe80::1",
    "fc00::1",
    "2001:db8::1",
    "2002:0808:0808::1",
    "64:ff9b::1",
    "invalid",
  ])
    assert.equal(publicAddress(ip), false, ip);
  const hosts = ["93.184.216.34"];
  const calls = [];
  const send = liveReceiver(
    async () => hosts,
    async (url, ip) => {
      calls.push(ip);
      return { code: 302 };
    },
  );
  const job = {
    url: "https://shop.example.org/webhook",
    id: randomUUID(),
    secret: "whsec_" + randomBytes(32).toString("base64"),
    message: { type: "webhook.test" },
  };
  for (const url of [
    "http://example.org",
    "https://x.example:9000",
    "https://user@x.example",
    "https://[::1]",
    "https://127.0.0.1/",
    "https://x.example/?a=b",
  ])
    assert.equal((await send({ ...job, url })).reason, "blocked");
  assert.equal((await send(job)).reason, "http");
  hosts.push("169.254.169.254");
  assert.equal((await send(job)).reason, "blocked");
  assert.deepEqual(calls, ["93.184.216.34"]);
});
