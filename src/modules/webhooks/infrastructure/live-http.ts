import { request } from "node:https";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { createHmac } from "node:crypto";
import { publicAddress } from "../../../platform/public-address";
export { publicAddress };
import type { Job, LiveReceiver, Result } from "../application/live";

// A new DNS lookup and a dedicated socket per delivery. Reject mixed public/private
// answers, pin one IP for the connection and preserve the original name for TLS.
export function signedHeaders(job: Job, body: string, now = Date.now()) {
  const timestamp = String(Math.floor(now / 1000));
  const signature = createHmac(
    "sha256",
    Buffer.from(job.secret.slice(6), "base64"),
  )
    .update(job.id + "." + timestamp + "." + body)
    .digest("base64");
  return {
    "content-type": "application/json",
    "content-length": String(Buffer.byteLength(body)),
    "webhook-id": job.id,
    "webhook-timestamp": timestamp,
    "webhook-signature": "v1," + signature,
  };
}
export type Transport = (
  url: URL,
  ip: string,
  body: string,
  headers: ReturnType<typeof signedHeaders>,
  signal: AbortSignal,
) => Promise<{ code: number; ack?: string | string[] }>;
const post: Transport = (url, ip, body, headers, signal) =>
  new Promise((resolve, reject) => {
    const req = request(
      {
        protocol: "https:",
        hostname: ip,
        servername: url.hostname,
        port: 443,
        path: url.pathname,
        method: "POST",
        agent: false,
        rejectUnauthorized: true,
        signal,
        headers: { ...headers, Host: url.hostname },
        maxHeaderSize: 8192,
      },
      (res) => {
        resolve({ code: res.statusCode ?? 0, ack: res.headers["payrako-ack"] });
        res.destroy();
      },
    );
    req.on("error", reject);
    req.end(body);
  });
export function liveReceiver(
  resolve = async (host: string) =>
    (await lookup(host, { all: true })).map((a) => a.address),
  transport: Transport = post,
): LiveReceiver {
  return async (job) => {
    const blocked: Result = { code: null, reason: "blocked" };
    const url = new URL(job.url);
    if (
      url.protocol !== "https:" ||
      url.port ||
      url.username ||
      url.password ||
      url.hash ||
      url.search ||
      !url.hostname.includes(".") ||
      isIP(url.hostname) ||
      url.hostname.includes(":")
    )
      return blocked;
    const signal = AbortSignal.timeout(5000);
    const ips = await Promise.race([
      resolve(url.hostname),
      new Promise<never>((_, reject) =>
        signal.addEventListener("abort", () => reject(new Error("timeout")), {
          once: true,
        }),
      ),
    ]);
    if (!ips.length || !ips.every(publicAddress)) return blocked;
    const body = JSON.stringify(job.message);
    const { code, ack } = await transport(
      url,
      ips[0],
      body,
      signedHeaders(job, body),
      signal,
    );
    if (code < 200 || code >= 300) return { code, reason: "http" };
    if (job.message.type === "webhook.test" && ack !== job.id)
      return { code, reason: "ack" };
    return { code, reason: null };
  };
}
