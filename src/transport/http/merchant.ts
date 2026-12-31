import type { Request } from "express";
import { assert } from "../../shared-kernel/rules";
export function merchantBearer(req: Request) {
  assert(
    !req.headers["payrako-merchant"] && !req.headers["payrako-person"],
    "forbidden",
  );
  const auth = req.headers.authorization;
  assert(auth && auth.startsWith("Bearer prk_live_"), "unauthorized");
  return auth.slice(7);
}
