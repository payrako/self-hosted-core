import { z } from "zod";
export const reference = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[a-zA-Z0-9._:/+=-]+$/);
