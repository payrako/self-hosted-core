import type { Currency } from "../../../shared-kernel/money";
export type Profile = { name: string; country: string; currency: Currency };
export type Merchant = Profile & { id: string; paused: boolean };
export interface Profiles {
  create(org: string, profile: Profile): Promise<string>;
  edit(org: string, id: string, profile: Profile): Promise<void>;
  pause(org: string, id: string, paused: boolean): Promise<void>;
  archive(org: string, archived: boolean): Promise<void>;
}
