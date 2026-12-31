export type Audit = (
  tenant: string,
  actor: "merchant" | "approver",
  action: string,
  subject: string,
) => Promise<void>;
