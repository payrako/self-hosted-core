// Shared by the catalog and the Node 24 scaffolder. Keep this module dependency-free.
export const hostedOnly = ["stripe", "adyen"] as const;
const reserved = new Set<string>([
  ...hostedOnly,
  ...Object.getOwnPropertyNames(Object.prototype),
  "prototype",
]);
export function isConnectorId(id: unknown): id is string {
  return (
    typeof id === "string" &&
    /^[a-z][a-z0-9-]{1,31}$/.test(id) &&
    !reserved.has(id)
  );
}
