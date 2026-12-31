import { z } from "zod";
const paymentMethod = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/);
export const nextAction = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("redirect"),
    paymentMethod,
    url: z
      .url()
      .max(4096)
      .refine((value) => {
        const u = new URL(value);
        return (
          !u.username &&
          !u.password &&
          (u.protocol === "https:" ||
            (u.protocol === "http:" && u.hostname === "127.0.0.1"))
        );
      }),
  }),
  z.strictObject({ type: z.literal("ussd"), paymentMethod }),
]);
