export type Observation = {
  status: string;
  reason: string | null;
  hasReference: boolean;
  createdAt: Date;
  notifiedAt: Date | null;
  connected: boolean;
  lease: Date | null;
};
export function reviewState(c: Observation, now: Date) {
  if (c.status !== "pending" && c.status !== "unknown") return "closed";
  if (c.lease && c.lease > now) return "checking";
  if (!c.connected) return "disconnected";
  if (!c.hasReference)
    return c.reason === "dispatch" && +now - +c.createdAt < 60000
      ? "checking"
      : "missing";
  if (
    +now - +c.createdAt >= 86400000 &&
    (!c.notifiedAt || +now - +c.notifiedAt >= 3600000)
  )
    return "expired";
  return c.status === "unknown" ? "attention" : "waiting";
}
export function retryDelay(failures: number, providerDelay: number) {
  return Math.max(
    Math.min(3600, 60 * 2 ** Math.min(failures, 6)),
    providerDelay,
  );
}
