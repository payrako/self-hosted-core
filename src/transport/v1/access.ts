import { getAlpha2Codes } from "i18n-iso-countries";
import { z } from "zod";
import { roles } from "../../modules/organizations/public-api";
import { currencies } from "../../shared-kernel/money";

const email = z.email().max(254).toLowerCase();
const name = z
  .string()
  .trim()
  .min(2)
  .max(80)
  .regex(/^[^\p{Cc}\p{Cf}]+$/u);
const password = z.string().min(1).max(128);
const strong = password.min(15).refine((value) => value.trim().length >= 15);
const code = z.string().regex(/^\d{8}$/);
const factor = z.string().regex(/^(?:\d{6}|[a-f0-9]{16})$/);
const id = z.uuid();
export const countries = Object.keys(getAlpha2Codes()).sort();
const profile = z.strictObject({
  name,
  country: z
    .string()
    .toUpperCase()
    .regex(/^[A-Z]{2}$/)
    .refine((code) => countries.includes(code)),
  currency: z.enum(currencies),
});
const grant = z.strictObject({ role: z.enum(roles), merchant: id.nullable() });
const command = <K extends string, F extends z.ZodRawShape>(
  action: K,
  fields: F,
) => z.strictObject({ action: z.literal(action), ...fields });
export const PublicCommand = z.discriminatedUnion("action", [
  command("request", { purpose: z.enum(["register", "reset"]), email }),
  command("register", { name, email, code, password: strong }),
  command("login", { email, password, factor: factor.optional() }),
  command("reset", {
    email,
    code,
    password: strong,
    factor: factor.optional(),
  }),
]);
export const SecurityCommand = z.discriminatedUnion("action", [
  command("profile", { name }),
  command("password", { password, next: strong, factor: factor.optional() }),
  command("enroll", { password }),
  command("enable", { code: z.string().regex(/^\d{6}$/) }),
  command("disable", { password, factor }),
  command("renewCodes", { password, factor }),
  command("revoke", { session: id }),
  command("revokeOthers", {}),
  command("logout", {}),
]);
const base = { organization: id, version: z.int().positive() };
export const TeamCommand = z.discriminatedUnion("action", [
  command("create", { name, profile }),
  command("respond", { organization: id, id, accept: z.boolean() }),
  command("rename", { ...base, name }),
  command("archive", { ...base, archived: z.boolean(), password }),
  command("invite", { ...base, email, grant, password }),
  command("revokeInvite", { ...base, id }),
  command("role", { ...base, id, grant, password }),
  command("remove", { ...base, id, password }),
  command("transfer", { ...base, id, password }),
  command("leave", { ...base, password }),
  command("merchant", { ...base, id: id.optional(), profile }),
  command("pause", { ...base, id, paused: z.boolean(), password }),
]);
export const EnvironmentCommand = z.strictObject({
  merchant: id,
  session: id,
  version: z.int().nonnegative(),
  environment: z.enum(["sandbox", "production"]),
});
export const EnvironmentSnapshot = EnvironmentCommand.omit({
  merchant: true,
  session: true,
}).extend({
  production: z.enum(["available", "disabled", "restricted", "role"]),
});
