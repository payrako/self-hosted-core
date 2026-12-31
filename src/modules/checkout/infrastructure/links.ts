import { createHmac, timingSafeEqual } from "node:crypto";
import { assert } from "../../../shared-kernel/rules";
export function links(
  origin: string,
  secret: string,
  purpose: "checkout" | "subscription" = "checkout",
) {
  const prefix = purpose === "checkout" ? "cs_live_" : "sub_live_";
  const sign = (id: string) =>
    createHmac("sha256", secret)
      .update("payrako:" + purpose + ":v1:" + origin + ":" + id)
      .digest("base64url");
  return {
    link(id: string) {
      assert(origin && secret, "checkout_disabled");
      return origin + "/pay#" + prefix + id + "." + sign(id);
    },
    verify(token: string) {
      const parts =
        /^([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\.([A-Za-z0-9_-]{43})$/.exec(
          token.startsWith(prefix) ? token.slice(prefix.length) : "",
        );
      assert(
        origin &&
          secret &&
          parts &&
          timingSafeEqual(Buffer.from(parts[2]), Buffer.from(sign(parts[1]))),
        "link_unavailable",
      );
      return parts[1];
    },
  };
}
