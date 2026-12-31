import { randomInt } from "node:crypto";
import { z } from "zod";
import { assert } from "../../../shared-kernel/rules";
import type { Registry, Sender, Shipment } from "../application/ports";
import type { Medium, Provider, Outcome } from "../domain/channel";

type Adapter = {
  url: (job: Shipment) => string;
  request: (job: Shipment) => { headers: Record<string, string>; body: string };
  accepted: (value: Record<string, unknown>, status: number) => boolean;
  safeRetry: boolean;
  reference: (value: Record<string, unknown>) => string;
};
const json = "application/json";
const resend: Adapter = {
  url: () => "https://api.resend.com/emails",
  safeRetry: true,
  request: ({ id, material: m, message }) => ({
    headers: {
      "Content-Type": json,
      Authorization: "Bearer " + m.secret,
      "Idempotency-Key": "payrako/" + id,
    },
    body: JSON.stringify({ from: m.sender, to: [m.recipient], ...message }),
  }),
  reference: (v) => String(v.id),
  accepted: (v) => typeof v.id === "string" && v.id.length > 0,
};
function brevo(medium: Medium): Adapter {
  const email = medium === "email";
  return {
    url: () =>
      "https://api.brevo.com/v3/" +
      (email ? "smtp/email" : "transactionalSMS/send"),
    safeRetry: false,
    request: ({ material: m, message }) => ({
      headers: { "Content-Type": json, "api-key": m.secret },
      body: JSON.stringify(
        email
          ? {
              sender: { email: m.sender },
              to: [{ email: m.recipient }],
              subject: message.subject,
              textContent: message.text,
            }
          : {
              sender: m.sender,
              recipient: m.recipient.slice(1),
              content: message.text,
              type: "transactional",
            },
      ),
    }),
    reference: (v) => String(v.messageId),
    accepted: (v) =>
      (typeof v.messageId === "string" && v.messageId.length > 0) ||
      (Number.isSafeInteger(v.messageId) && Number(v.messageId) > 0),
  };
}
const queuedMessage = z.object({
  success: z.literal(true),
  data: z.object({
    id: z.uuid(),
    channel: z.literal("sms"),
    status: z.enum(["queued", "sent", "delivered"]),
  }),
});
const djosend: Adapter = {
  url: () => "https://api.djosend.com/api/v1/messages",
  // No published retention guarantee covering the full outbox lifetime.
  safeRetry: false,
  request: ({ id, material: m, message }) => ({
    headers: {
      "Content-Type": json,
      "x-api-key": m.secret,
      "Idempotency-Key": "payrako-" + id,
    },
    body: JSON.stringify({
      channel: "sms",
      to: m.recipient,
      body: message.text,
      senderNameId: m.sender || undefined,
    }),
  }),
  reference: (v) => queuedMessage.parse(v).data.id,
  accepted: (value, status) =>
    status === 202 && queuedMessage.safeParse(value).success,
};
const twilio: Adapter = {
  url: ({ material: m }) => {
    assert(/^AC[0-9a-f]{32}$/i.test(m.account), "invalid_request");
    return (
      "https://api.twilio.com/2010-04-01/Accounts/" +
      m.account +
      "/Messages.json"
    );
  },
  safeRetry: false,
  request: ({ material: m, message, callback }) => ({
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization:
        "Basic " + Buffer.from(m.keyId + ":" + m.secret).toString("base64"),
    },
    body: new URLSearchParams({
      From: m.sender,
      To: m.recipient,
      Body: message.text,
      ...(callback ? { StatusCallback: callback } : {}),
    }).toString(),
  }),
  reference: (v) => String(v.sid),
  accepted: (v) =>
    typeof v.sid === "string" &&
    /^(SM|MM)[0-9a-f]{32}$/i.test(v.sid) &&
    v.status !== "failed" &&
    v.status !== "undelivered",
};
const adapters: Record<Medium, Partial<Record<Provider, Adapter>>> = {
  email: { resend, brevo: brevo("email") },
  sms: { twilio, djosend, brevo: brevo("sms") },
};
export type Transport = (url: string, init: RequestInit) => Promise<Response>;
function retryDelay(value: string | null) {
  if (!value) return 0;
  const seconds = /^\d+$/.test(value)
    ? Number(value)
    : Math.ceil((Date.parse(value) - Date.now()) / 1000);
  // Never schedule malformed input into the past or beyond message expiry.
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  return Math.min(seconds + randomInt(1, 6), 23 * 3600);
}
async function submit(
  transport: Transport,
  a: Adapter,
  job: Shipment,
): Promise<Outcome> {
  const response = await transport(a.url(job), {
    method: "POST",
    ...a.request(job),
    signal: AbortSignal.timeout(8000),
    redirect: "error",
    cache: "no-store",
  });
  try {
    if (response.status === 429)
      return {
        kind: "throttled",
        retryAfter: retryDelay(response.headers.get("retry-after")),
      };
    if (response.status === 401 || response.status === 403)
      return "credentials";
    if (
      response.status === 408 ||
      response.status === 409 ||
      response.status >= 500
    )
      return "provider";
    if (!response.ok) return "rejected";
    const value = await response.json();
    if (
      !value ||
      typeof value !== "object" ||
      !a.accepted(value, response.status)
    )
      return "unknown";
    const reference = a.reference(value);
    return /^[!-~]{1,512}$/.test(reference)
      ? { kind: "accepted", reference }
      : "unknown";
  } finally {
    if (!response.bodyUsed)
      await response.body?.cancel().catch(() => undefined);
  }
}
export function senders(transport: Transport = fetch): Registry {
  return (medium, provider): Sender => {
    const adapter = adapters[medium]?.[provider];
    assert(adapter, "invalid_request");
    return {
      safeRetry: adapter.safeRetry,
      send: (job) => submit(transport, adapter, job),
    };
  };
}
