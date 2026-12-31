import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { isIP } from "node:net";
import { publicAddress } from "../../../platform/public-address";
import { assert, Problem } from "../../../shared-kernel/rules";
import { Transient } from "../domain/source";

export type Reply = { status: number; body: string; retryAfter?: number };
export type Transport = (
  url: URL,
  headers: Record<string, string>,
  signal: AbortSignal,
) => Promise<Reply>;
export type Get = (
  url: URL,
  headers: Record<string, string>,
  empty?: number,
) => Promise<string | null>;
export function endpoint(raw: string) {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Problem("sync_blocked");
  }
  assert(
    url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.port &&
      !url.hash &&
      !url.search &&
      raw === url.origin + url.pathname &&
      url.hostname.includes(".") &&
      !isIP(url.hostname) &&
      !url.hostname.includes(":") &&
      /^[a-z0-9._~/-]+$/i.test(url.pathname),
    "sync_blocked",
  );
  return url;
}

export function outbound(
  resolve = async (host: string) =>
    (await lookup(host, { all: true })).map((x) => x.address),
): Transport {
  return async (url, headers, signal) => {
    const addresses = await Promise.race([
      resolve(url.hostname),
      new Promise<never>((_, reject) =>
        signal.addEventListener(
          "abort",
          () => reject(new Transient("sync_network")),
          { once: true },
        ),
      ),
    ]);
    assert(
      addresses.length > 0 && addresses.every(publicAddress),
      "sync_blocked",
    );
    // Pin the validated IP for this socket. TLS still checks the original name.
    return new Promise<Reply>((ok, fail) => {
      const req = request(
        {
          hostname: addresses[0],
          servername: url.hostname,
          agent: false,
          port: 443,
          method: "GET",
          path: url.pathname + url.search,
          signal,
          headers: {
            ...headers,
            Host: url.hostname,
            "Accept-Encoding": "identity",
            "Cache-Control": "no-store",
          },
          rejectUnauthorized: true,
          maxHeaderSize: 16384,
        },
        (res) => {
          const status = res.statusCode ?? 0;
          if (status !== 200) {
            const raw = res.headers["retry-after"];
            const retryAfter = raw
              ? /^\d+$/.test(raw)
                ? Number(raw)
                : Math.ceil((Date.parse(raw) - Date.now()) / 1000)
              : 0;
            ok({
              status,
              body: "",
              retryAfter: Number.isFinite(retryAfter)
                ? Math.max(0, retryAfter)
                : 0,
            });
            res.destroy();
            return;
          }
          const chunks: Buffer[] = [];
          let total = 0;
          res.on("error", fail);
          res.on("aborted", () => fail(new Transient("sync_network")));
          res.on("data", (chunk: Buffer) => {
            total += chunk.length;
            if (total > 4194304) {
              fail(new Problem("sync_large"));
              res.destroy();
              return;
            }
            chunks.push(chunk);
          });
          res.on("end", () => {
            if (!res.complete) return fail(new Transient("sync_network"));
            try {
              ok({
                status,
                body: new TextDecoder("utf-8", { fatal: true }).decode(
                  Buffer.concat(chunks),
                ),
              });
            } catch {
              fail(new Problem("sync_format"));
            }
          });
        },
      );
      req.on("error", fail);
      req.end();
    });
  };
}
export function reader(transport: Transport, host: string): Get {
  let calls = 0,
    bytes = 0;
  const deadline = AbortSignal.timeout(40000);
  return async (url, headers, empty) => {
    assert(
      url.origin === "https://" + host &&
        !url.username &&
        !url.password &&
        !url.hash,
      "sync_blocked",
    );
    assert(++calls <= 80, "sync_large");
    let result: Reply;
    try {
      deadline.throwIfAborted();
      result = await transport(
        url,
        headers,
        AbortSignal.any([deadline, AbortSignal.timeout(12000)]),
      );
    } catch (error) {
      if (error instanceof Problem) throw error;
      throw new Transient("sync_network");
    }
    const { status, body } = result;
    if (status === empty) return null;
    if (status === 429 || status === 408 || status >= 500)
      throw new Transient(
        status === 429 ? "sync_rate" : "sync_remote",
        result.retryAfter,
      );
    if (status === 401 || status === 403) throw new Problem("report_key");
    if (status >= 300 && status < 400) throw new Problem("sync_blocked");
    assert(status === 200, "sync_remote");
    bytes += Buffer.byteLength(body);
    assert(bytes <= 16777216, "sync_large");
    return body;
  };
}
export function json(raw: string | null): unknown {
  try {
    if (raw) return JSON.parse(raw);
  } catch {
    /* Discard the untrusted upstream payload. */
  }
  throw new Problem("sync_format");
}
