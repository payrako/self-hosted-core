import type { Person, Purpose, SignedIn, Proof } from "../domain/person";
export interface Secrets {
  password(value: string): Promise<string>;
  matches(value: string, hash?: string): Promise<boolean>;
  token(): string;
  digest(value: string): string;
  challenge(): string;
  enroll(email: string): { secret: string; uri: string };
  codes(): string[];
  step(secret: string, value: string): number | undefined;
  seal(value: string, context: string): string;
  open(value: string, context: string): string;
}
export interface Identities {
  find(email: string, lock?: boolean): Promise<Person | undefined>;
  create(email: string, name: string, hash: string): Promise<Person>;
  challenge(
    email: string,
    purpose: Purpose,
    digest: string,
    code: string,
  ): Promise<void>;
  consume(email: string, purpose: Purpose, digest: string): Promise<void>;
  password(id: string, hash: string): Promise<void>;
  rename(id: string, name: string): Promise<void>;
  start(id: string, digest: string): Promise<void>;
  identify(digest: string, lock?: boolean): Promise<SignedIn>;
  sessions(
    person: string,
  ): Promise<{ id: string; created: Date; expires: Date }[]>;
  revoke(person: string, session?: string, except?: string): Promise<void>;
  pending(session: string, secret: string): Promise<void>;
  enrollment(session: string): Promise<string>;
  factor(
    person: string,
    secret: string | null,
    step: number | null,
    recovery: string[],
  ): Promise<void>;
  replaceCodes(person: string, codes: string[]): Promise<void>;
  used(person: string, proof: Proof): Promise<void>;
  log(person: string, event: string): Promise<void>;
}
export type Access = { identities: Identities };
