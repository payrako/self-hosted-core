import {
  Basket,
  Breakdown,
  CreditNote,
  BillingAdmin,
  BillingCommand,
  BillingResult,
  BillingPanel,
  BillingReply,
  Catalog,
  CatalogQuery,
  InvoiceQuery,
  InvoicePage,
  InvoiceDetail,
  InvoicePdf,
} from "./transport/v1/billing";
import {
  Activity,
  Analytics,
  CaseAction,
  Event,
  Command,
  Policy,
  Outcome,
  Schedule,
  Currency,
  statuses,
  Provider,
} from "./transport/v1/schemas";
import { z } from "zod";
import { nextAction } from "./platform/action";
import { extended, hasNativeHooks, hasDirect } from "./psp";
import { mkdirSync, writeFileSync } from "node:fs";
const json = (schema: z.ZodType) => {
  const { $schema, ...result } = z.toJSONSchema(schema, { io: "input" });
  return result;
};
const Operation = z.object({
  id: z.uuid(),
  kind: z.string(),
  amount: z.int(),
  currency: Currency,
  state: z.enum(statuses),
  parent: z.uuid().nullable(),
  version: z.int(),
  revision: z.int(),
  createdAt: z.string(),
  routing: z.object({
    strategy: z.string(),
    reason: z.string(),
    order: z.array(Provider),
  }),
  split: z.array(z.int()).optional(),
});
const schemas = {
  Command: json(Command),
  Operation: json(Operation),
  Policy: json(Policy),
  Event: json(Event),
  Outcome: json(Outcome),
  Schedule: json(Schedule),
};
const ref = (name: keyof typeof schemas) => ({
  $ref: "#/components/schemas/" + name,
});
const paths: Record<string, Record<string, unknown>> = {};
function add(
  method: string,
  path: string,
  request?: unknown,
  response: unknown = { type: "object" },
  idempotent = false,
) {
  const params: unknown[] = Array.from(path.matchAll(/{(\w+)}/g), (m) => ({
    in: "path",
    name: m[1],
    required: true,
    schema: { type: "string" },
  }));
  if (idempotent)
    params.push({
      in: "header",
      name: "Idempotency-Key",
      required: true,
      schema: { type: "string", minLength: 8, maxLength: 128 },
    });
  if (path === "/v1/operations" && method === "get")
    params.push({
      in: "query",
      name: "before",
      schema: { type: "string", format: "uuid" },
    });
  if (path === "/v1/activity")
    params.push({
      in: "query",
      name: "status",
      schema: { type: "string", enum: ["queued", "delivered", "dead"] },
    });
  if (path === "/hooks/{tenant}")
    params.push({
      in: "header",
      name: "Payrako-Signature",
      required: true,
      schema: { type: "string" },
    });
  const content = (schema: unknown) => ({ "application/json": { schema } });
  if (method === "get")
    for (const name of path === "/v1/analytics"
      ? ["currency", "days"]
      : path === "/v1/operations"
        ? ["currency", "state", "search", "provider", "days", "kind", "limit"]
        : [])
      params.push({ in: "query", name, schema: { type: "string" } });
  paths[path] ??= {};
  paths[path][method] = {
    security: path.startsWith("/v1") ? [{ bearer: [] }] : [],
    parameters: params,
    requestBody: request
      ? { required: true, content: content(request) }
      : undefined,
    responses: {
      ...(path === "/hooks/{tenant}/{provider}"
        ? {
            200: {
              description: "Accepted provider webhook",
              content: content(response),
            },
          }
        : {}),
      [method === "post" ? 201 : 200]: {
        description: "Success",
        content: content(response),
      },
      default: {
        description: "Problem",
        content: content(
          json(z.object({ code: z.string(), requestId: z.string() })),
        ),
      },
    },
  };
}
add("post", "/v1/operations", ref("Command"), ref("Operation"), true);
add(
  "get",
  "/v1/operations",
  undefined,
  json(
    z.object({
      items: z.array(Operation.extend({ provider: Provider.nullable() })),
      next: z.uuid().nullable(),
    }),
  ),
);
add(
  "get",
  "/v1/operations/{id}",
  undefined,
  json(
    Operation.extend({
      link: z.string().optional(),
      ...(hasDirect ? { nextAction: nextAction.optional() } : {}),
      actions: z.array(
        z.object({
          kind: z.enum(["refund", "capture", "cancel"]),
          remaining: z.int().positive(),
        }),
      ),
      events: z.array(
        z.object({
          payload: Event,
          status: z.string(),
          created_at: z.string(),
        }),
      ),
      attempts: z.array(
        z.object({ id: z.string(), status: z.string(), provider: z.string() }),
      ),
      reviews: z.array(z.object({ reason: z.string() })),
    }),
  ),
);
add("post", "/v1/operations/{id}/approve", undefined, ref("Operation"));
add(
  "get",
  "/v1/rules",
  undefined,
  json(
    z.object({
      version: z.int(),
      policy: Policy,
      history: z.array(z.object({ version: z.int(), policy: Policy })),
    }),
  ),
);
add(
  "post",
  "/v1/rules",
  json(z.object({ expected: z.int(), policy: z.union([Policy, z.string()]) })),
);
add(
  "post",
  "/v1/simulate",
  json(
    z.object({
      policy: z.union([Policy, z.string()]),
      key: z.string(),
      request: Command,
    }),
  ),
);
add("post", "/v1/schedules", ref("Schedule"), undefined, true);
add(
  "patch",
  "/v1/schedules/{id}",
  json(z.object({ status: z.enum(["active", "paused", "revoked"]) })),
);
add("post", "/v1/events/{id}/replay");
add(
  "get",
  "/v1/accounts",
  undefined,
  json(
    z.object({
      enabled: z.array(Provider),
      suspended: z.boolean(),
      daily_limit: z.int(),
      ...(hasDirect
        ? {
            direct: z.record(
              z.string(),
              z.object({
                methods: z.array(z.string()),
                currencies: z.array(Currency),
                phonePattern: z.string(),
              }),
            ),
          }
        : {}),
    }),
  ),
);
add(
  "post",
  "/v1/accounts",
  json(z.object({ provider: Provider, enabled: z.boolean() })),
);
add("post", "/v1/operations/{id}/cases", json(CaseAction));
add("get", "/v1/activity", undefined, json(Activity));
add(
  "get",
  "/v1/metrics",
  undefined,
  json(
    z.object({
      total: z.string(),
      uncertain: z.string(),
      dead: z.string(),
      backlog: z.string(),
      reviews: z.string(),
    }),
  ),
);
add("get", "/v1/capabilities");
add("get", "/v1/analytics", undefined, json(Analytics));
add("get", "/health");
add("post", "/hooks/{tenant}", ref("Outcome"));
if (hasNativeHooks)
  add("post", "/hooks/{tenant}/{provider}", {
    type: "object",
    description:
      "Provider-specific signed JSON verified by the selected sandbox adapter.",
  });
add(
  "get",
  "/checkout/{token}",
  undefined,
  json(z.object({ amount: z.int(), currency: Currency })),
);
add("post", "/checkout/{token}");
const directory = extended ? "dist/contracts/sandbox" : "contracts/0.1.0";
mkdirSync(directory, { recursive: true });
const write = (file: string, value: unknown) =>
  writeFileSync(
    directory + "/" + file + ".json",
    JSON.stringify(value, null, 2) + "\n",
  );
write("openapi", {
  openapi: "3.1.0",
  info: {
    title: "Payrako Sandbox",
    version: extended ? "0.1.0+sandbox" : "0.1.0",
  },
  paths,
  components: {
    securitySchemes: { bearer: { type: "http", scheme: "bearer" } },
    schemas,
  },
});
write("event", z.toJSONSchema(Event));
write("policy", z.toJSONSchema(Policy, { io: "input" }));

// The console protocol evolves independently from the public payment SDK.
import {
  EnvironmentCommand,
  EnvironmentSnapshot,
  PublicCommand,
  SecurityCommand,
  TeamCommand,
} from "./transport/v1/access";
import { roles } from "./modules/organizations/public-api";
const text = z.string(),
  id = z.uuid(),
  role = z.enum(["owner", ...roles]);
const grant = { role: z.enum(roles), merchant: id.nullable() };
import {
  ProductionOverview,
  OperationFilter,
  ProductionOperations,
} from "./transport/v1/production";
const AccessSnapshot = z.object({
  countries: z.array(text),
  me: z.object({
    person: id,
    name: text,
    email: text,
    mfa: z.boolean(),
    session: id,
  }),
  sessions: z.array(z.object({ id, created: text, expires: text })),
  invitations: z.array(
    z.object({
      id,
      organization: id,
      name: text,
      role: z.enum(roles),
      merchant: text.nullable(),
      expires: text,
    }),
  ),
  organizations: z.array(
    z.object({
      id,
      name: text,
      version: z.int(),
      role,
      archived: z.boolean(),
      permissions: z.object({
        manage: z.boolean(),
        operate: z.boolean(),
        approve: z.boolean(),
        grants: z.array(z.enum(roles)),
      }),
      members: z.array(
        z.object({
          id,
          name: text,
          email: text,
          role,
          merchant: id.nullable(),
        }),
      ),
      merchants: z.array(
        z.object({
          id,
          name: text,
          country: text,
          selection: EnvironmentSnapshot,
          currency: Currency,
          paused: z.boolean(),
        }),
      ),
      invitations: z.array(
        z.object({ id, email: text, ...grant, issuer: id, expires: text }),
      ),
      history: z.array(
        z.object({
          actor: text,
          at: text,
          action: text,
          subject: text.nullable(),
        }),
      ),
    }),
  ),
});
const jsonBody = (type: z.ZodType) => ({
  "application/json": { schema: json(type) },
});
const endpoint = (output: z.ZodType, input?: z.ZodType) => ({
  security: input === PublicCommand ? [] : [{ personalSession: [] }],
  ...(input
    ? { requestBody: { required: true, content: jsonBody(input) } }
    : {}),
  responses: {
    200: { description: "Success", content: jsonBody(output) },
    default: {
      description: "Request rejected",
      content: jsonBody(z.object({ code: text, requestId: text })),
    },
  },
});
const sessionResponse = z.object({ token: text });
const ok = z.object({ ok: z.literal(true) });
write("access", {
  openapi: "3.1.0",
  info: { title: "Payrako Console", version: "0.1.0" },
  paths: {
    "/v1/auth": {
      post: endpoint(z.union([sessionResponse, ok]), PublicCommand),
    },
    "/v1/environment": {
      post: {
        ...endpoint(EnvironmentSnapshot, EnvironmentCommand),
        parameters: [
          {
            in: "header",
            name: "Payrako-Person",
            required: true,
            schema: json(id),
          },
        ],
      },
    },
    "/v1/workspace": { get: endpoint(AccessSnapshot) },
    "/v1/security": {
      post: endpoint(
        z.union([
          ok,
          sessionResponse.extend({ recovery: z.array(text).optional() }),
          z.object({ secret: text, uri: text }),
        ]),
        SecurityCommand,
      ),
    },
    "/v1/organizations": {
      post: endpoint(
        z.object({ organization: id, merchant: id.optional() }),
        TeamCommand,
      ),
    },
  },
  components: {
    securitySchemes: { personalSession: { type: "http", scheme: "bearer" } },
  },
});

import {
  CredentialCommand,
  CredentialSnapshot,
} from "./transport/v1/credentials";
const consoleHeaders = (environment: "sandbox" | "production") => ({
  Environment: {
    in: "header",
    name: "Payrako-Environment",
    required: true,
    schema: json(z.literal(environment)),
    description: "Selected workspace. Cannot authorize a change of runtime.",
  },
  Session: {
    in: "header",
    name: "Payrako-Session",
    required: true,
    schema: json(id),
    description:
      "Session ID returned by the workspace, in addition to personal authentication.",
  },
  Revision: {
    in: "header",
    name: "Payrako-Revision",
    required: true,
    schema: json(z.int().nonnegative()),
    description:
      "Current merchant selection version. Refresh the workspace after a conflict.",
  },
});
const parameters = [
  ...["Environment", "Session", "Revision"].map((name) => ({
    $ref: "#/components/parameters/" + name,
  })),
  { in: "header", name: "Payrako-Merchant", required: true, schema: json(id) },
  { in: "header", name: "Payrako-Person", required: true, schema: json(id) },
];
write("credentials", {
  openapi: "3.1.0",
  info: { title: "Payrako Merchant Credentials", version: "0.1.0" },
  paths: {
    "/v1/credentials": {
      get: { ...endpoint(CredentialSnapshot), parameters },
      post: {
        ...endpoint(
          z.union([ok, z.object({ id, secret: text })]),
          CredentialCommand,
        ),
        parameters,
      },
    },
  },
  components: {
    parameters: consoleHeaders("sandbox"),
    securitySchemes: { personalSession: { type: "http", scheme: "bearer" } },
  },
});
import {
  RoutingCommand,
  RoutingSnapshot,
  RoutingReply,
} from "./transport/v1/live-routing";
import {
  MonitorCommand,
  MonitorSnapshot,
  MonitorReply,
} from "./transport/v1/live-monitor";
import {
  NotificationCommand,
  NotificationReply,
} from "./transport/v1/notifications";
import { CaseCommand, CaseReply } from "./transport/v1/discrepancies";
import { SourceCommand, SourceReply } from "./transport/v1/statement-sync";
import { SettlementCommand, SettlementReply } from "./transport/v1/settlements";
import { LiveCommand, LiveSnapshot, LiveReply } from "./transport/v1/live";
import { stripeProtocol, adyenProtocol } from "./transport/v1/hosted";
function hostedEndpoint(
  protocol: typeof stripeProtocol | typeof adyenProtocol,
) {
  return {
    get: { ...endpoint(protocol.snapshot), parameters },
    post: { ...endpoint(protocol.reply, protocol.command), parameters },
  };
}
function liveHook(stripe: boolean) {
  return {
    post: {
      description: stripe
        ? "Stripe snapshot events, signed over the original bytes."
        : "Adyen Standard notifications. Every NotificationRequestItem requires additionalData.hmacSignature.",
      security: stripe ? [{ stripeSignature: [] }] : [],
      parameters: [
        { in: "path", name: "tenant", required: true, schema: json(id) },
      ],
      requestBody: {
        required: true,
        content: jsonBody(
          stripe
            ? z.object({}).loose()
            : z.object({
                live: z.literal("true"),
                notificationItems: z
                  .array(
                    z.object({
                      NotificationRequestItem: z
                        .object({
                          additionalData: z
                            .object({ hmacSignature: text })
                            .loose(),
                        })
                        .loose(),
                    }),
                  )
                  .min(1)
                  .max(32),
              }),
        ),
      },
      responses: {
        200: { description: "Acknowledged", content: jsonBody(ok) },
        default: { description: "Refused" },
      },
    },
  };
}
import { requestKeyPattern } from "./shared-kernel/rules";
import {
  LiveKeyCommand,
  LiveKeyReply,
  LiveKeySnapshot,
  MerchantPaymentInput,
  MerchantPage,
  MerchantPayment,
} from "./transport/v1/merchant";
import {
  CheckoutSettings,
  CheckoutCommand,
  CheckoutLink,
  CheckoutPage,
  CheckoutSession,
  CheckoutInput,
  CheckoutConsent,
  PayerView,
} from "./transport/v1/checkout";
import {
  DisputePanel,
  DisputeReply,
  DisputeAdmin,
  DisputeDetail,
  DisputePage,
  DefenseOptions,
  DecisionInput,
  DisputeQuery,
} from "./transport/v1/disputes";
import { ReconciliationPage } from "./transport/v1/settlements";
import {
  RefundInput,
  RefundView,
  RefundBalance,
  RefundPage,
  RefundPanel,
  RefundReply,
  RefundAdmin,
} from "./transport/v1/refunds";
import {
  SubscriptionPanel,
  SubscriptionAdmin,
  SubscriptionReply,
  SubscriptionDetail,
  SubscriptionInput,
  SubscriptionQuery,
  SubscriptionChange,
  SubscriptionLink,
  SubscriptionPage,
  SubscriptionConsent,
  SubscriptionPayer,
} from "./transport/v1/subscriptions";
const resourceId = { name: "id", in: "path", required: true, schema: json(id) };
write("checkout", {
  openapi: "3.1.0",
  info: { title: "Payrako Payer", version: "1.0.0" },
  security: [{ checkout: [] }],
  paths: {
    "/v1/checkout/subscription/invoices/{id}/credit-notes/{noteId}": {
      get: {
        ...endpoint(InvoicePdf),
        security: [{ subscription: [] }],
        operationId: "downloadSubscriptionCreditNote",
        parameters: [resourceId, { ...resourceId, name: "noteId" }],
      },
    },
    "/v1/checkout/subscription/invoices/{id}": {
      get: {
        ...endpoint(InvoicePdf),
        security: [{ subscription: [] }],
        operationId: "downloadSubscriptionInvoice",
        parameters: [resourceId],
      },
    },
    "/v1/checkout/subscription": {
      get: {
        ...endpoint(SubscriptionPayer),
        security: [{ subscription: [] }],
        operationId: "viewSubscription",
      },
      post: {
        ...endpoint(SubscriptionPayer, SubscriptionConsent),
        security: [{ subscription: [] }],
        operationId: "confirmSubscription",
      },
    },
    "/v1/checkout": {
      get: {
        ...endpoint(PayerView),
        security: [{ checkout: [] }],
        operationId: "viewCheckout",
      },
      post: {
        ...endpoint(PayerView, CheckoutConsent),
        security: [{ checkout: [] }],
        operationId: "confirmCheckout",
      },
    },
  },
  components: {
    securitySchemes: {
      subscription: {
        type: "http",
        scheme: "bearer",
        bearerFormat: "sub_live_",
      },
      checkout: { type: "http", scheme: "bearer", bearerFormat: "cs_live_" },
    },
  },
});
write("live", {
  openapi: "3.1.0",
  info: { title: "Payrako Live Collections", version: "0.1.0" },
  paths: {
    "/hooks/alerts/{provider}/{channel}": {
      post: {
        description:
          "Delivery receipts for one verified channel. Authenticate Svix, Djosend v1, Twilio form signatures or a dedicated Brevo bearer before matching the provider message ID.",
        security: [
          { svixSignature: [] },
          { djosendSignature: [] },
          { twilioSignature: [] },
          { brevoToken: [] },
        ],
        parameters: [
          {
            in: "path",
            name: "provider",
            required: true,
            schema: json(z.enum(["resend", "twilio", "djosend", "brevo"])),
          },
          { in: "path", name: "channel", required: true, schema: json(id) },
        ],
        requestBody: {
          required: true,
          content: {
            ...jsonBody(z.object({}).loose()),
            "application/x-www-form-urlencoded": {
              schema: {
                type: "object",
                additionalProperties: { type: "string" },
              },
            },
          },
        },
        responses: {
          200: {
            description: "Processed, duplicate or unrelated",
            content: jsonBody(ok),
          },
          default: { description: "Rejected" },
        },
      },
    },
    "/v1/live/operations": {
      post: {
        ...endpoint(ProductionOperations, OperationFilter),
        parameters,
        summary: "Read the merchant ledger with filters and cursor pagination",
      },
    },
    "/v1/live/overview": {
      get: { ...endpoint(ProductionOverview), parameters },
    },
    "/v1/live/settlements/notifications": {
      post: { ...endpoint(NotificationReply, NotificationCommand), parameters },
    },
    "/v1/live/settlements/cases": {
      post: { ...endpoint(CaseReply, CaseCommand), parameters },
    },
    "/v1/live/settlements/sources": {
      post: { ...endpoint(SourceReply, SourceCommand), parameters },
    },
    "/v1/live/settlements": {
      post: { ...endpoint(SettlementReply, SettlementCommand), parameters },
    },
    "/v1/live/billing": {
      get: { ...endpoint(BillingPanel), parameters },
      post: { ...endpoint(BillingReply, BillingAdmin), parameters },
    },
    "/v1/live/subscriptions": {
      get: { ...endpoint(SubscriptionPanel), parameters },
      post: { ...endpoint(SubscriptionReply, SubscriptionAdmin), parameters },
    },
    "/v1/live/disputes": {
      get: { ...endpoint(DisputePanel), parameters },
      post: { ...endpoint(DisputeReply, DisputeAdmin), parameters },
    },
    "/v1/live/refunds": {
      get: { ...endpoint(RefundPanel), parameters },
      post: { ...endpoint(RefundReply, RefundAdmin), parameters },
    },
    "/v1/live/checkout": {
      get: { ...endpoint(CheckoutSettings), parameters },
      post: { ...endpoint(ok, CheckoutCommand), parameters },
    },
    "/v1/live/keys": {
      get: { ...endpoint(LiveKeySnapshot), parameters },
      post: { ...endpoint(LiveKeyReply, LiveKeyCommand), parameters },
    },
    "/v1/live/monitor": {
      get: { ...endpoint(MonitorSnapshot), parameters },
      post: { ...endpoint(MonitorReply, MonitorCommand), parameters },
    },
    "/v1/live/routing": {
      get: { ...endpoint(RoutingSnapshot), parameters },
      post: { ...endpoint(RoutingReply, RoutingCommand), parameters },
    },
    "/v1/live/stripe": hostedEndpoint(stripeProtocol),
    "/v1/live/adyen": hostedEndpoint(adyenProtocol),
    "/hooks/live/{tenant}/stripe": liveHook(true),
    "/hooks/live/{tenant}/adyen": liveHook(false),
    "/v1/live/jeko": {
      get: { ...endpoint(LiveSnapshot), parameters },
      post: { ...endpoint(LiveReply, LiveCommand), parameters },
    },
    "/hooks/live/{tenant}/jeko": {
      post: {
        description:
          "Authenticate the unmodified payload before interpreting a payment receipt.",
        security: [{ jekoSignature: [] }],
        parameters: [
          { in: "path", name: "tenant", required: true, schema: json(id) },
          {
            in: "header",
            name: "Jeko-Event",
            required: true,
            schema: json(text),
          },
        ],
        requestBody: {
          required: true,
          content: jsonBody(z.object({}).loose()),
        },
        responses: {
          200: { description: "Acknowledged", content: jsonBody(ok) },
          default: { description: "Refused" },
        },
      },
    },
  },
  components: {
    parameters: consoleHeaders("production"),
    securitySchemes: {
      personalSession: { type: "http", scheme: "bearer" },
      svixSignature: { type: "apiKey", in: "header", name: "svix-signature" },
      djosendSignature: {
        type: "apiKey",
        in: "header",
        name: "x-djosend-signature",
      },
      twilioSignature: {
        type: "apiKey",
        in: "header",
        name: "x-twilio-signature",
      },
      brevoToken: { type: "http", scheme: "bearer" },
      stripeSignature: {
        type: "apiKey",
        in: "header",
        name: "Stripe-Signature",
      },
      jekoSignature: { type: "apiKey", in: "header", name: "Jeko-Signature" },
    },
  },
});

const merchantEndpoint = (type: z.ZodType, input?: z.ZodType) => ({
  ...endpoint(type, input),
  security: [{ liveKey: [] }],
});
const query = (name: string, schema: z.ZodType) => ({
  name,
  in: "query",
  required: false,
  schema: json(schema),
});
const idempotencyHeader = {
  name: "Idempotency-Key",
  in: "header",
  required: true,
  schema: json(z.string().regex(requestKeyPattern)),
};
const create = merchantEndpoint(MerchantPayment, MerchantPaymentInput);
write("merchant", {
  openapi: "3.1.0",
  info: {
    title: "Payrako Merchant Payments",
    version: "1.0.0",
    description:
      "Server only. Amounts are XOF units or EUR/USD cents. Read-only grants cannot create payments or retrieve action links. No browser session or merchant header.",
  },
  paths: {
    "/v1/merchant/billing": {
      get: {
        ...merchantEndpoint(Catalog),
        operationId: "billingCatalog",
        parameters: [
          query("after", id),
          query("reference", CatalogQuery.shape.reference.unwrap()),
        ],
      },
      post: {
        ...merchantEndpoint(BillingResult, BillingCommand),
        operationId: "billingCommand",
        parameters: [idempotencyHeader],
        summary:
          "Manage billing. Tax rules and credits require fiscal. Enrollment, price changes and unpaid credits require subscriptions.",
      },
    },
    "/v1/merchant/billing/preview": {
      post: {
        ...merchantEndpoint(Breakdown, Basket),
        operationId: "previewInvoice",
        summary: "Price compatible catalog lines without issuing or charging.",
      },
    },
    "/v1/merchant/billing/invoices/{id}/credit-notes/{noteId}": {
      get: {
        ...merchantEndpoint(CreditNote),
        operationId: "getCreditNote",
        parameters: [resourceId, { ...resourceId, name: "noteId" }],
      },
    },
    "/v1/merchant/billing/invoices/{id}/credit-notes/{noteId}/pdf": {
      get: {
        ...merchantEndpoint(InvoicePdf),
        operationId: "downloadCreditNote",
        parameters: [resourceId, { ...resourceId, name: "noteId" }],
      },
    },
    "/v1/merchant/billing/invoices": {
      get: {
        ...merchantEndpoint(InvoicePage),
        operationId: "listInvoices",
        parameters: [
          query("after", id),
          query("limit", z.int().min(1).max(50)),
          query("reference", InvoiceQuery.shape.reference.unwrap()),
          query("status", InvoiceQuery.shape.status.unwrap()),
        ],
      },
    },
    "/v1/merchant/billing/invoices/{id}": {
      get: {
        ...merchantEndpoint(InvoiceDetail),
        operationId: "getInvoice",
        parameters: [resourceId],
      },
    },
    "/v1/merchant/billing/invoices/{id}/pdf": {
      get: {
        ...merchantEndpoint(InvoicePdf),
        operationId: "downloadInvoice",
        parameters: [resourceId],
      },
    },
    "/v1/merchant/subscriptions": {
      get: {
        ...merchantEndpoint(SubscriptionPage),
        operationId: "listSubscriptions",
        parameters: [
          query("after", id),
          query("limit", z.int().min(1).max(50)),
          query("reference", SubscriptionQuery.shape.reference.unwrap()),
          query("status", SubscriptionQuery.shape.status.unwrap()),
        ],
      },
      post: {
        ...merchantEndpoint(SubscriptionLink, SubscriptionInput),
        operationId: "createSubscription",
        summary:
          "Reserve fixed terms and return a private consent URL. Requires subscriptions permission.",
        parameters: [idempotencyHeader],
      },
    },
    "/v1/merchant/subscriptions/{id}": {
      get: {
        ...merchantEndpoint(SubscriptionDetail),
        operationId: "getSubscription",
        parameters: [resourceId],
      },
    },
    "/v1/merchant/subscriptions/{id}/change": {
      post: {
        ...merchantEndpoint(SubscriptionDetail, SubscriptionChange),
        operationId: "changeSubscription",
        summary:
          "Pause, resume or permanently cancel at the reviewed revision.",
        parameters: [resourceId, idempotencyHeader],
      },
    },
    "/v1/merchant/disputes": {
      get: {
        ...merchantEndpoint(DisputePage),
        operationId: "listDisputes",
        summary: "List merchant payment disputes with the disputes grant.",
        parameters: [
          query("limit", z.int().min(1).max(50)),
          query("after", id),
          query("paymentId", id),
          query("status", DisputeQuery.shape.status.unwrap()),
          query("provider", DisputeQuery.shape.provider.unwrap()),
        ],
      },
    },
    "/v1/merchant/disputes/{id}": {
      get: {
        ...merchantEndpoint(DisputeDetail),
        operationId: "getDispute",
        parameters: [
          { name: "id", in: "path", required: true, schema: json(id) },
        ],
      },
    },
    "/v1/merchant/disputes/{id}/requirements": {
      get: {
        ...merchantEndpoint(DefenseOptions),
        operationId: "getDisputeRequirements",
        summary: "Check current processor options and evidence requirements.",
        parameters: [
          { name: "id", in: "path", required: true, schema: json(id) },
        ],
      },
    },
    "/v1/merchant/disputes/{id}/respond": {
      post: {
        ...merchantEndpoint(DisputeDetail, DecisionInput),
        operationId: "respondToDispute",
        summary:
          "Accept liability or submit a defense once. Use base64 PDF or JPEG, up to 3 MiB combined.",
        parameters: [
          { name: "id", in: "path", required: true, schema: json(id) },
          {
            name: "Idempotency-Key",
            in: "header",
            required: true,
            schema: json(z.string().regex(requestKeyPattern)),
          },
        ],
      },
    },
    "/v1/merchant/refund-reconciliations": {
      get: {
        ...merchantEndpoint(ReconciliationPage),
        operationId: "listRefundReconciliations",
        summary:
          "Read refund and credit note reconciliation for API-originated transactions. Requires read and reconciliation. Bank entry identifiers stay in the console.",
        parameters: [
          query("limit", z.int().min(1).max(20)),
          query("after", id),
          query("paymentId", id),
          query("refundId", id),
          query("creditNoteId", id),
          query("invoiceId", id),
        ],
      },
    },
    "/v1/merchant/refunds": {
      post: {
        ...merchantEndpoint(RefundView, RefundInput),
        operationId: "createRefund",
        summary:
          "Refund once through the original processor. Omit amount to refund the full remainder. Requires refunds permission and a stable reference and key.",
        parameters: [
          {
            name: "Idempotency-Key",
            in: "header",
            required: true,
            schema: json(z.string().regex(requestKeyPattern)),
          },
        ],
      },
      get: {
        ...merchantEndpoint(RefundPage),
        operationId: "listRefunds",
        parameters: [
          query("limit", z.int().min(1).max(50)),
          query("after", id),
          query("paymentId", id),
          query("reference", z.string().min(3).max(64)),
        ],
      },
    },
    "/v1/merchant/refunds/{id}": {
      get: {
        ...merchantEndpoint(RefundView),
        operationId: "getRefund",
        parameters: [
          { name: "id", in: "path", required: true, schema: json(id) },
        ],
      },
    },
    "/v1/merchant/payments/{id}/refund-balance": {
      get: {
        ...merchantEndpoint(RefundBalance),
        operationId: "getRefundBalance",
        parameters: [
          { name: "id", in: "path", required: true, schema: json(id) },
        ],
      },
    },
    "/v1/merchant/checkout-sessions": {
      post: {
        ...merchantEndpoint(CheckoutLink, CheckoutInput),
        operationId: "createCheckoutSession",
        summary:
          "Issue a scoped checkout URL. Persist the same reference and idempotency key. A replay can only recover an open URL using its original key.",
        parameters: [
          {
            name: "Idempotency-Key",
            in: "header",
            required: true,
            schema: json(z.string().regex(requestKeyPattern)),
          },
        ],
      },
      get: {
        ...merchantEndpoint(CheckoutPage),
        operationId: "listCheckoutSessions",
        parameters: [
          query("limit", z.int().min(1).max(50)),
          query("after", id),
          query("reference", z.string().min(3).max(64)),
        ],
      },
    },
    "/v1/merchant/checkout-sessions/{id}": {
      get: {
        ...merchantEndpoint(CheckoutSession),
        operationId: "getCheckoutSession",
        parameters: [
          { name: "id", in: "path", required: true, schema: json(id) },
        ],
      },
    },
    "/v1/merchant/checkout-sessions/{id}/cancel": {
      post: {
        ...merchantEndpoint(CheckoutSession, z.strictObject({})),
        operationId: "cancelCheckoutSession",
        summary:
          "Idempotently close an open session. A submitted payment cannot be cancelled here.",
        parameters: [
          { name: "id", in: "path", required: true, schema: json(id) },
        ],
      },
    },
    "/v1/merchant/payments": {
      post: {
        ...create,
        operationId: "createPayment",
        summary: "Collect using direct XOF or the published hosted policy",
        description:
          "Persist one Idempotency-Key per merchant intent. Repeat it with the same body to recover the current payment. Changed intent or duplicate order returns 409. A pending or unknown outcome must never trigger a second payment.",
        parameters: [
          {
            name: "Idempotency-Key",
            in: "header",
            required: true,
            schema: json(z.string().regex(requestKeyPattern)),
          },
        ],
        responses: {
          ...create.responses,
          200: {
            ...create.responses[200],
            description:
              "Current payment, including pending and unknown outcomes. Authorized does not imply capture.",
            headers: {
              "Idempotency-Replayed": {
                schema: { type: "string", enum: ["true", "false"] },
              },
            },
          },
        },
      },
      get: {
        ...merchantEndpoint(MerchantPage),
        operationId: "listPayments",
        summary: "Newest API payments first",
        parameters: [
          query("limit", z.int().min(1).max(50)),
          query("after", id),
          query("reference", z.string().min(3).max(64)),
        ],
      },
    },
    "/v1/merchant/payments/{id}": {
      get: {
        ...merchantEndpoint(MerchantPayment),
        operationId: "getPayment",
        summary: "Retrieve an API payment, without payer actions",
        parameters: [
          { name: "id", in: "path", required: true, schema: json(id) },
        ],
      },
    },
  },
  components: {
    securitySchemes: {
      liveKey: { type: "http", scheme: "bearer", bearerFormat: "prk_live_" },
    },
  },
});
