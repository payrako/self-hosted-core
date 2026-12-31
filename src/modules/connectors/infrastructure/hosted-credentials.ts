import { z } from "zod";
import { assert } from "../../../shared-kernel/rules";
import type { CredentialSource } from "../application/ports";
import { stripeTest, adyenTest } from "./hosted";

const formats = {
  stripe: z.strictObject({
    apiKey: z.string().regex(/^sk_test_[a-zA-Z0-9]{16,240}$/),
  }),
  adyen: z.strictObject({
    apiKey: z
      .string()
      .min(24)
      .max(512)
      .regex(/^[!-~]+$/)
      .refine((value) => !/^(sk_live_|prk_|usr_|live_)/i.test(value)),
    merchantAccount: z.string().regex(/^[a-zA-Z0-9_.-]{2,80}$/),
  }),
};
type Hosted = keyof typeof formats;
const ids: Hosted[] = ["stripe", "adyen"];
export const hostedProfiles = ids.map((id) => ({
  id,
  mode: "hosted" as const,
  fields: Object.keys(formats[id].shape),
  validate(_tenant: string, values: Readonly<Record<string, string>>) {
    assert(formats[id].safeParse(values).success, "invalid_credentials_format");
  },
}));
// Keep the hosted-only API distinct from the routable processor registry.
// Clients are created for one merchant use, never cached on a singleton.
export async function hostedFor(
  resolve: CredentialSource,
  tenant: string,
  id: Hosted,
) {
  const profile = hostedProfiles.find((item) => item.id === id);
  assert(profile, "unknown_connector");
  const values = await resolve(tenant, id);
  assert(values, "vault_unavailable");
  profile.validate(tenant, values);
  return id === "stripe"
    ? stripeTest(values.apiKey)
    : adyenTest(values.apiKey, values.merchantAccount);
}
