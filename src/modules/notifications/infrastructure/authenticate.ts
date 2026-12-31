import { createHmac, timingSafeEqual } from "node:crypto";
import { assert } from "../../../shared-kernel/rules";
import type { Incoming } from "../application/receipts";
import type { Medium } from "../domain/channel";
import type { Observation, Report } from "../domain/delivery";

type Target = {
  medium: Medium;
  secret: string;
  callback: string;
  account?: string;
};
type Fields = Record<string, unknown>;
function header(request: Incoming, name: string) {
  const s = request.headers[name];
  assert(
    typeof s === "string" && s.length > 0 && s.length <= 2048,
    "invalid_signature",
  );
  return s;
}
function equal(a: string, b: string) {
  const left = Buffer.from(a),
    right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
function fresh(timestamp: string, now: number) {
  const millis = /^\d{10}$/.test(timestamp)
    ? Number(timestamp) * 1000
    : /^\d{13}$/.test(timestamp)
      ? Number(timestamp)
      : /^\d{4}-\d\d-\d\dT.*Z$/.test(timestamp)
        ? Date.parse(timestamp)
        : NaN;
  assert(Math.abs(now - millis) <= 300000, "invalid_signature");
}
function fields(value: unknown): Fields {
  assert(
    value && typeof value === "object" && !Array.isArray(value),
    "invalid_request",
  );
  return value as Fields;
}
function json(raw: Buffer): Fields {
  let data;
  try {
    data = JSON.parse(raw.toString("utf8"));
  } catch {
    data = null;
  }
  return fields(data);
}
function text(value: unknown) {
  assert(
    typeof value === "string" && /^[!-~]{1,512}$/.test(value),
    "invalid_request",
  );
  return value;
}
function status(
  value: unknown,
  map: Record<string, Observation>,
): Observation | undefined {
  const label = text(value);
  return Object.hasOwn(map, label) ? map[label] : undefined;
}
function resend(
  req: Incoming,
  target: Target,
  now: number,
): Report | undefined {
  const id = header(req, "svix-id"),
    timestamp = header(req, "svix-timestamp");
  fresh(timestamp, now);
  const digest = createHmac(
    "sha256",
    Buffer.from(target.secret.slice(6), "base64"),
  )
    .update(id + "." + timestamp + ".")
    .update(req.raw)
    .digest("base64");
  assert(
    header(req, "svix-signature")
      .split(/\s+/)
      .some((s) => equal(s, "v1," + digest)),
    "invalid_signature",
  );
  const body = json(req.raw);
  const result = status(body.type, {
    "email.sent": "sent",
    "email.delivery_delayed": "delayed",
    "email.delivered": "delivered",
    "email.failed": "failed",
    "email.bounced": "bounced",
    "email.suppressed": "blocked",
    "email.complained": "complained",
  });
  if (!result) return;
  return {
    event: text(id),
    reference: text(fields(body.data).email_id),
    status: result,
  };
}
function djosend(
  req: Incoming,
  target: Target,
  now: number,
): Report | undefined {
  const timestamp = header(req, "x-djosend-timestamp");
  fresh(timestamp, now);
  const digest = createHmac("sha256", target.secret)
    .update(timestamp + ".")
    .update(req.raw)
    .digest("hex");
  assert(
    header(req, "x-djosend-signature")
      .split(",")
      .some((s) => equal(s.trim(), "v1=" + digest)),
    "invalid_signature",
  );
  const body = json(req.raw);
  assert(
    header(req, "x-djosend-event-id") === body.id &&
      header(req, "x-djosend-event-type") === body.type,
    "invalid_signature",
  );
  if (body.type !== "message.delivery_report") return;
  const data = fields(body.data);
  if (data.channel && data.channel !== "sms") return;
  const message =
    data.message && typeof data.message === "object"
      ? fields(data.message)
      : {};
  const result = status(data.status ?? data.deliveryStatus ?? message.status, {
    sent: "sent",
    delivered: "delivered",
    undelivered: "failed",
    failed: "failed",
    expired: "failed",
    rejected: "blocked",
    delayed: "delayed",
  });
  if (!result) return;
  return {
    event: text(body.id),
    reference: text(data.messageId ?? message.id ?? data.id),
    status: result,
  };
}
function brevo(req: Incoming, target: Target): Report | undefined {
  assert(
    equal(header(req, "authorization"), "Bearer " + target.secret),
    "invalid_signature",
  );
  const data = json(req.raw),
    sms = target.medium === "sms";
  const label = sms ? data.msg_status : data.event;
  if (!label) return;
  const result = status(label, {
    request: "sent",
    sent: "sent",
    soft_bounce: "delayed",
    deferred: "delayed",
    delivered: "delivered",
    hard_bounce: "bounced",
    blocked: "blocked",
    invalid_email: "failed",
    error: "failed",
    spam: "complained",
    complaint: "complained",
  });
  if (!result) return;
  const id = sms ? data.messageId : data["message-id"];
  if (typeof id === "number")
    assert(Number.isSafeInteger(id) && id > 0, "invalid_request");
  return {
    reference: text(typeof id === "number" ? String(id) : id),
    status: result,
  };
}
function twilio(req: Incoming, target: Target): Report | undefined {
  assert(target.callback.startsWith("https://"), "invalid_signature");
  const form = new URLSearchParams(req.raw.toString("utf8"));
  const names = [...form.keys()].sort();
  assert(
    names.length <= 128 && new Set(names).size === names.length,
    "invalid_request",
  );
  const mac = createHmac("sha1", target.secret).update(target.callback);
  for (const name of names) mac.update(name).update(form.get(name)!);
  assert(
    equal(header(req, "x-twilio-signature"), mac.digest("base64")) &&
      !!target.account &&
      form.get("AccountSid") === target.account,
    "invalid_signature",
  );
  const result = status(form.get("MessageStatus") ?? form.get("SmsStatus"), {
    sent: "sent",
    delivered: "delivered",
    failed: "failed",
    undelivered: "failed",
    canceled: "failed",
  });
  if (!result) return;
  return {
    reference: text(form.get("MessageSid") ?? form.get("SmsSid")),
    status: result,
  };
}

const adapters = { resend, twilio, brevo, djosend };
export function authenticate(req: Incoming, target: Target, now = Date.now()) {
  assert(
    req.raw.length > 0 &&
      req.raw.length <= 65536 &&
      req.contentType ===
        (req.provider === "twilio"
          ? "application/x-www-form-urlencoded"
          : "application/json"),
    "invalid_request",
  );
  return adapters[req.provider](req, target, now);
}
