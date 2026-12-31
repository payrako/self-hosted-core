import { z } from "zod";
export const secret = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .regex(/^[!-~]+$/);
export const destination = z
  .url({ protocol: /^https$/ })
  .max(1024)
  .refine((s) => {
    if (!URL.canParse(s)) return false;
    const u = new URL(s);
    return (
      !u.username &&
      !u.password &&
      !u.hash &&
      !u.search &&
      !u.port &&
      u.hostname.includes(".") &&
      !u.hostname.endsWith(".local") &&
      !u.hostname.endsWith(".localhost") &&
      !/^[\d.]+$/.test(u.hostname)
    );
  });
