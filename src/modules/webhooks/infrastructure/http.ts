import { signed } from "../../identity/public-api";
import { assert } from "../../../shared-kernel/rules";
import type { Receiver } from "../application/notifications";
export function sandboxReceiver(url: string | undefined): Receiver | undefined {
  if (!url) return;
  assert(
    ["http://receiver:8080/events", "http://127.0.0.1:4618/events"].includes(
      url,
    ),
    "invalid_destination",
  );
  return async (event) => {
    const body = JSON.stringify(event.payload);
    try {
      const response = await fetch(url, {
        method: "POST",
        body,
        headers: {
          "content-type": "application/json",
          "payrako-signature": signed(event.tenant, body),
          "payrako-tenant": event.tenant,
        },
        signal: AbortSignal.timeout(4000),
        redirect: "error",
      });
      await response.body?.cancel();
      return response.ok;
    } catch {
      // Failure to acknowledge only retries the notification, never the operation.
      return false;
    }
  };
}
