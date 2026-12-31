import { createServer, type IncomingMessage } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { merchantJeko } from "../psp/jeko/merchant";
import { LocalJournal } from "../merchant-trial/journal";
import { Trial } from "../merchant-trial/trial";

const secret = /^[a-f0-9]{64}$/;
async function read(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 8192) throw Error("too_large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

// No published port. The authenticated dashboard is the only application client.
export function trialServer(trial: Trial, token: string) {
  if (!secret.test(token)) throw Error("invalid_configuration");
  const expected = Buffer.from("Bearer " + token);
  const sweep = setInterval(() => trial.expire(), 30000);
  sweep.unref();
  const server = createServer(
    { requestTimeout: 15000, headersTimeout: 5000 },
    async (req, res) => {
      const reply = (code: number, data: unknown) => {
        res
          .writeHead(code, {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          })
          .end(JSON.stringify(data));
      };
      if (req.url === "/health" && req.method === "GET")
        return reply(200, { ok: true });
      const auth = Buffer.from(req.headers.authorization ?? "");
      const session = req.headers["x-dashboard-session"];
      if (
        req.url !== "/v1/trial" ||
        req.method !== "POST" ||
        req.headers["content-type"] !== "application/json" ||
        typeof session !== "string" ||
        !secret.test(session) ||
        auth.length !== expected.length ||
        !timingSafeEqual(auth, expected)
      )
        return reply(403, { error: "forbidden" });
      try {
        const result = await trial.handle(session, await read(req));
        reply("error" in result ? 400 : 200, result);
      } catch {
        reply(503, { error: "unavailable" });
      }
    },
  );
  server.on("close", () => clearInterval(sweep));
  return server;
}

if (require.main === module) {
  const token = process.env.MERCHANT_TRIAL_TOKEN ?? "";
  const key = process.env.MERCHANT_TRIAL_KEY ?? "";
  if (
    process.env.PAYRAKO_ENV !== "merchant-trial" ||
    !secret.test(key) ||
    key === token ||
    process.env.DATABASE_URL
  )
    throw Error("isolated_merchant_trial_required");
  process.umask(0o077);
  const journal = new LocalJournal(
    "/var/lib/payrako-trial/merchant.sqlite",
    Buffer.from(key, "hex"),
  );
  const trial = new Trial(journal, merchantJeko(fetch));
  const app = trialServer(trial, token);
  app.listen(8080, "0.0.0.0");
  process.once("SIGTERM", () => app.close(() => journal.close()));
}
