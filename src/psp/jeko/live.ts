import type { LiveConnector } from "../../modules/connectors/public-api";
import { merchantJeko } from "./merchant";
import { verifyReceipt, type Config } from "./protocol";

// The production transport is supplied only by the independent live composition root.
export function liveJeko(exchange: Config["exchange"]): LiveConnector {
  const direct = merchantJeko(exchange);
  function checked<T extends { apiKeyId?: string }>(keys: T) {
    if (!keys.apiKeyId) throw Error("missing_key_id");
    return { ...keys, apiKeyId: keys.apiKeyId };
  }
  return {
    id: "jeko",
    ...direct,
    async stores(keys) {
      return direct.stores(checked(keys));
    },
    async collect(account, input) {
      return direct.collect(checked(account), input);
    },
    async check(account, input, id, method) {
      return direct.check(checked(account), input, id, method);
    },
    flow: "direct",
    currencies: ["XOF"],
    minAmount: 1,
    verify({ storeId, webhookSecret }, input) {
      return webhookSecret
        ? verifyReceipt({ storeId, webhookSecret }, input)
        : null;
    },
  };
}
