// Standalone development fixture. Its ledger is isolated from Payrako and discarded on restart.
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { createHmac, randomUUID } from "node:crypto";
import { z } from "zod";
import { methods, phonePattern, usesUssd, type Method } from "./protocol";
import { localAccount, loopback, merchants } from "./local";

const create = z.strictObject({
  storeId: z.uuid(),
  amountCents: z.int().positive().multipleOf(100),
  currency: z.literal("XOF"),
  reference: z.string().min(5).max(100),
  paymentDetails: z.strictObject({
    type: z.literal("redirect"),
    data: z.strictObject({
      paymentMethod: z.enum(methods),
      forceProviderDirect: z.literal(true),
      payerPhone: z.string().regex(new RegExp(phonePattern)),
      successUrl: z.literal("https://merchant.invalid/success"),
      errorUrl: z.literal("https://merchant.invalid/error"),
    }),
  }),
});
type LocalPayment = {
  id: string;
  tenant: string;
  storeId: string;
  reference: string;
  amountCents: number;
  paymentMethod: Method;
  created: number;
  transactionId?: string;
};
const lifetime = 30 * 60 * 1000;
const root = "/partner_api/payment_requests";
function transaction(p: LocalPayment) {
  return {
    id: p.transactionId,
    amount: { amount: p.amountCents, currency: "XOF" },
    status: "success",
    paymentMethod: p.paymentMethod,
    transactionType: "payment",
    storeId: p.storeId,
    transactionDetails: { id: p.id, reference: p.reference },
  };
}
function json(res: ServerResponse, status: number, data: unknown) {
  res
    .writeHead(status, { "Content-Type": "application/json" })
    .end(JSON.stringify(data));
}
async function body(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 8192) throw Error("payload_too_large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
function page(res: ServerResponse, p: LocalPayment) {
  const amount = (p.amountCents / 100).toLocaleString("fr-FR");
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy":
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    "Referrer-Policy": "no-referrer",
  });
  res.end(`<!doctype html><html lang="fr"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Payrako · Simulation opérateur</title>
<style>body{font:16px/1.5 system-ui;background:#f5f8f4;color:#162019;margin:0;display:grid;place-items:center;min-height:100svh}main{width:min(82vw,370px);background:white;border:1px solid #dfe7df;border-radius:20px;padding:clamp(18px,5vw,32px);box-sizing:border-box}small{color:#24552b;background:#edf9e7;border-radius:20px;padding:6px 12px}h1{font-size:28px;margin:24px 0 8px}p{color:#445449}button{font:600 16px system-ui;width:100%;padding:14px;border:0;background:#a2e870;color:#112b14;border-radius:10px;cursor:pointer;margin-top:12px}</style>
<main><small>Payrako · Simulation ${p.paymentMethod}</small><h1>${amount} F CFA</h1>
${p.transactionId ? "<p>Paiement de test confirmé. Vous pouvez revenir dans Payrako.</p>" : "<p>Ce test local ne débite aucun compte. Aucun code secret n’est demandé.</p><form method=post><button>Confirmer la simulation</button></form>"}</main></html>`);
}
export function emulator(options: {
  browser: string;
  api: string;
  ussdMs?: number;
}) {
  if (process.env.PAYRAKO_ENV !== "sandbox") throw Error("sandbox_only");
  const origin = loopback(options.browser);
  if (options.api !== "http://api:4600") loopback(options.api);
  const records = new Map<string, LocalPayment>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const accounts = merchants.map((tenant) => ({
    tenant,
    ...localAccount(tenant, origin),
  }));
  function schedule(fn: () => void, ms: number) {
    const timer = setTimeout(() => {
      timers.delete(timer);
      fn();
    }, ms);
    timers.add(timer);
    timer.unref();
  }
  async function notify(p: LocalPayment, tries = 0) {
    const raw = JSON.stringify(transaction(p));
    const sig = createHmac(
      "sha256",
      localAccount(p.tenant, origin).webhookSecret,
    )
      .update(raw)
      .digest("hex");
    try {
      const result = await fetch(options.api + "/hooks/" + p.tenant + "/jeko", {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(4000),
        headers: {
          "Content-Type": "application/json",
          "Jeko-Signature": sig,
          "Jeko-Event": "TRANSACTION_COMPLETED",
        },
        body: raw,
      });
      await result.body?.cancel();
      if (result.status === 200) return;
    } catch {
      /* A later lookup can still reconcile the payment. */
    }
    if (tries < 3) schedule(() => void notify(p, tries + 1), 1000 * 2 ** tries);
  }
  function pay(p: LocalPayment) {
    if (p.transactionId || p.created + lifetime <= Date.now()) return;
    p.transactionId = "txn_" + randomUUID();
    void notify(p);
  }
  async function handle(req: IncomingMessage, res: ServerResponse) {
    res.setHeader("Cache-Control", "no-store");
    const path = req.url ?? "";
    if (path === "/health" && req.method === "GET")
      return json(res, 200, { mode: "local" });
    if (path.startsWith("/operator/")) {
      const p = records.get(path.slice("/operator/".length));
      if (!p || usesUssd(p.paymentMethod) || p.created + lifetime <= Date.now())
        return json(res, 410, {});
      if (req.method === "POST") pay(p);
      else if (req.method !== "GET") return json(res, 405, {});
      return page(res, p);
    }
    const keyId = req.headers["x-api-key-id"];
    const [tenant, slot] = typeof keyId === "string" ? keyId.split(".") : [];
    const candidates =
      tenant &&
      z.uuid().safeParse(tenant).success &&
      (!slot || /^[a-f0-9]{32}$/.test(slot))
        ? [{ tenant, ...localAccount(tenant, origin, slot) }]
        : accounts;
    const account = candidates.find(
      (a) =>
        a.apiKey === req.headers["x-api-key"] &&
        a.apiKeyId === req.headers["x-api-key-id"],
    );
    if (!account) return json(res, 401, {});
    let item: LocalPayment | undefined;
    if (req.method === "POST" && path === root) {
      const data = create.parse(await body(req));
      if (data.storeId !== account.storeId) return json(res, 403, {});
      for (const [id, old] of records) {
        if (old.created + 2 * lifetime < Date.now()) records.delete(id);
        else if (
          old.storeId === data.storeId &&
          old.reference === data.reference
        )
          return json(res, 409, {
            id: "payment_request_exists_with_reference",
          });
      }
      if (records.size >= 5000) return json(res, 429, {});
      item = {
        tenant: account.tenant,
        id: randomUUID(),
        reference: data.reference,
        storeId: data.storeId,
        amountCents: data.amountCents,
        created: Date.now(),
        paymentMethod: data.paymentDetails.data.paymentMethod,
      };
      const saved = item;
      records.set(item.id, item);
      if (usesUssd(item.paymentMethod))
        schedule(() => pay(saved), options.ussdMs ?? 3500);
    } else if (req.method === "GET" && path.startsWith(root + "/")) {
      item = records.get(path.slice(root.length + 1));
    }
    if (!item || item.tenant !== account.tenant) return json(res, 404, {});
    const { id, reference, storeId, paymentMethod } = item;
    const status = item.transactionId
      ? "success"
      : item.created + lifetime <= Date.now()
        ? "error"
        : "pending";
    if (status === "pending") res.setHeader("Retry-After", "15");
    return json(res, req.method === "POST" ? 201 : 200, {
      id,
      reference,
      storeId,
      paymentMethod,
      type: "redirect",
      status,
      transaction: item.transactionId ? transaction(item) : null,
      redirectUrl: usesUssd(paymentMethod)
        ? "https://pay.jeko.africa/pay_request/pr/" + id
        : origin + "/operator/" + id,
      errorReason: status === "error" ? "EXPIRED" : null,
    });
  }
  const server = createServer((req, res) => {
    void handle(req, res).catch(() =>
      json(res, 400, { id: "invalid_request" }),
    );
  });
  server.on("close", () => {
    for (const timer of timers) clearTimeout(timer);
  });
  return server;
}
if (require.main === module) {
  const docker = process.env.PAYRAKO_JEKO_CONTAINER === "1";
  emulator({
    browser: process.env.PAYRAKO_JEKO_BROWSER ?? "http://127.0.0.1:4619",
    api: docker ? "http://api:4600" : "http://127.0.0.1:4600",
  }).listen(docker ? 8080 : 4619, docker ? "0.0.0.0" : "127.0.0.1");
}
