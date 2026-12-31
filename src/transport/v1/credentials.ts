import { z } from "zod";
import { scopes } from "../../modules/credentials/public-api";
const password = z.string().min(1).max(128);
const factor = z
  .string()
  .regex(/^(?:\d{6}|[a-f0-9]{16})$/)
  .optional();
const id = z.uuid(),
  version = z.int().positive();
export const credentialName = z
  .string()
  .trim()
  .min(2)
  .max(56)
  .regex(/^[\p{L}\p{N} ._()\/-]+$/u)
  .refine((n) => !/(prk_(?:test|live)_|sk_(live|test)_|usr_)/i.test(n));
const permissions = z.array(z.enum(scopes)).min(1).max(scopes.length);
const days = z.int().min(1).max(365);
const provider = z.string().regex(/^[a-z][a-z0-9_-]{1,31}$/);
const base = { password, factor };
export const CredentialCommand = z.discriminatedUnion("action", [
  z.strictObject({
    ...base,
    action: z.literal("issue"),
    name: credentialName,
    scopes: permissions,
    days,
  }),
  z.strictObject({
    ...base,
    action: z.literal("edit"),
    id,
    version,
    name: credentialName,
    scopes: permissions,
  }),
  z.strictObject({
    ...base,
    action: z.literal("rotate"),
    id,
    version,
    days,
    overlap: z.union([z.literal(0), z.literal(15), z.literal(1440)]),
  }),
  z.strictObject({ ...base, action: z.literal("revoke"), id, version }),
  z.strictObject({
    ...base,
    action: z.literal("store"),
    provider,
    version: z.int().nonnegative(),
    values: z.record(
      z.string().regex(/^[a-zA-Z][a-zA-Z0-9]{0,31}$/),
      z.string().min(1).max(1024),
    ),
  }),
  z.strictObject({ ...base, action: z.literal("check"), provider, version }),
  z.strictObject({ ...base, action: z.literal("forget"), provider, version }),
]);
const text = z.string();
export const CredentialSnapshot = z.strictObject({
  environment: z.literal("sandbox"),
  paused: z.boolean(),
  available: z.boolean(),
  keys: z.array(
    z.strictObject({
      id,
      name: text,
      prefix: text,
      version,
      scopes: permissions,
      creator: text,
      createdAt: text,
      expiresAt: text,
      retireAt: text.nullable(),
      revokedAt: text.nullable(),
      lastUsedAt: text.nullable(),
      state: z.enum(["active", "retiring", "replaced", "expired", "revoked"]),
    }),
  ),
  profiles: z.array(
    z.strictObject({
      id: text,
      fields: z.array(text),
      mode: z.enum(["emulator", "hosted"]),
    }),
  ),
  credentials: z.array(
    z.strictObject({
      provider,
      version,
      changedAt: text,
      checkedAt: text.nullable(),
      usedAt: text.nullable(),
      revokedAt: text.nullable(),
    }),
  ),
  events: z.array(
    z.strictObject({
      action: text,
      actor: text.nullable(),
      at: text,
      subject: text,
    }),
  ),
});
