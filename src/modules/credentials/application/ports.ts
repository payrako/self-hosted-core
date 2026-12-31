import type {
  Change,
  Context,
  Credential,
  Envelope,
  Grant,
  Key,
  Material,
  Provider,
} from "../domain/policy";
export type Admin = { tenant: string; person: string };
export type Machine = {
  tenant: string;
  keyId: string;
  digest: string;
  scopes: readonly string[];
};
export type Minted = {
  id: string;
  prefix: string;
  secret: string;
  digest: string;
};
export type Sealer = {
  available(): boolean;
  seal(context: Context, value: Material): Envelope;
  open(context: Context, record: Envelope): Material;
};
export interface Records {
  keys(): Promise<Key[]>;
  key(id: string): Promise<Key | undefined>;
  insert(
    key: Omit<Minted, "secret">,
    grant: Grant,
    days: number,
  ): Promise<void>;
  revise(id: string, grant: Grant): Promise<void>;
  retire(id: string, next: string, minutes: number): Promise<void>;
  revoke(id: string): Promise<void>;
  providers(): Promise<Credential[]>;
  write(context: Context, record: Envelope): Promise<void>;
  read(context: Context): Promise<Envelope>;
  forget(provider: string): Promise<void>;
  checked(provider: string): Promise<void>;
  audit(action: Change["action"] | "limits", subject: string): Promise<void>;
  events(): Promise<
    { actor: string | null; action: string; subject: string; at: Date }[]
  >;
}
export type Session = {
  admin: Admin;
  now: Date;
  paused: boolean;
  records: Records;
  disconnect(provider: string): Promise<void>;
};
export type Policy = {
  providers: readonly Provider[];
  mint: () => Minted;
  vault: Sealer;
};
