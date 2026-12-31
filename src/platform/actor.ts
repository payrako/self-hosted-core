import { AsyncLocalStorage } from "node:async_hooks";
export const machineContext = new AsyncLocalStorage<{
  keyId: string;
  tenant: string;
  digest: string;
  scopes: readonly string[];
}>();
export const actorContext = new AsyncLocalStorage<{
  person: string;
  tenant: string;
  digest: string;
  role: string;
  choice?: {
    environment: "sandbox" | "production";
    version: number;
    session: string;
  };
}>();
