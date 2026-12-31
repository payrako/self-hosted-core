import {
  ConnectorRegistry,
  validateId,
} from "../modules/connectors/public-api";
import { assert } from "../shared-kernel/rules";
import { builtins } from "./builtins";
import { installed } from "./installed";

export function loadRegistry(config: string | undefined) {
  const keys = config?.trim()
    ? config.split(",").map((name) => name.trim())
    : [];
  assert(new Set(keys).size === keys.length, "duplicate_connector");
  if (keys.length)
    assert(process.env.PAYRAKO_ENV === "sandbox", "sandbox_only");
  const extra = keys.map((id) => {
    validateId(id);
    const create = installed.get(id);
    assert(create, "unknown_connector");
    const adapter = create();
    assert(adapter.id === id, "connector_id_mismatch");
    return adapter;
  });
  return new ConnectorRegistry([...builtins, ...extra]);
}
// Read once, before boot. Neither HTTP input nor merchant policies can select code paths.
export const catalog = loadRegistry(process.env.PAYRAKO_SANDBOX_CONNECTORS);
export const defaultProviders = builtins.map((c) => c.id);
export const extended = catalog.providers.length > defaultProviders.length;

export const hasDirect = Object.keys(catalog.direct).length > 0;
export const hasNativeHooks = catalog.providers.some((id) => {
  const adapter = catalog.connector(id);
  return adapter.mode === "sandbox" && !!adapter.verifyWebhook;
});
