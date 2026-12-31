export type Person = {
  id: string;
  name: string;
  email: string;
  password_hash: string;
  factor: string | null;
  recovery: string[];
  last_step: string | null;
};
export type SignedIn = {
  person: string;
  email: string;
  name: string;
  session: string;
  mfa: boolean;
};
export type Purpose = "register" | "reset";
export type Challenge = { email: string; code: string };
export type SignIn = { email: string; password: string; factor?: string };
export type SecurityCommand =
  | { action: "profile"; name: string }
  | { action: "password"; password: string; next: string; factor?: string }
  | { action: "enroll"; password: string }
  | { action: "enable"; code: string }
  | { action: "disable" | "renewCodes"; password: string; factor: string }
  | { action: "revoke"; session: string }
  | { action: "revokeOthers" };
export type Proof = { step: number } | { recovery: string };
