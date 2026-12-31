import type {
  Address,
  Channel,
  Medium,
  Mutation,
  Notice,
  Provider,
  Query,
  Rules,
  Outcome,
  Version,
  Resolution,
} from "../domain/channel";
import type { Content } from "../domain/message";
export type Shipment = {
  id: string;
  tenant: string;
  tries: number;
  replays: number;
  provider: Provider;
  medium: Medium;
  material: Readonly<Record<string, string>>;
  message: Content;
  channel: string;
  callback?: string;
};
export type Sender = {
  safeRetry: boolean;
  send(job: Shipment): Promise<Outcome>;
};
export type Registry = (medium: Medium, provider: Provider) => Sender;

export interface Store {
  paused: boolean;
  now: Date;
  view(query: Query): Promise<unknown>;
  current(id: string): Promise<Channel | undefined>;
  enroll(
    address: Address,
    settings: Rules,
    previous?: Channel,
  ): Promise<string>;
  verify(channel: Channel, code: string): Promise<boolean>;
  update(
    channel: Channel,
    action: "remove" | "pause" | "resume" | "rules",
    rules?: Rules,
  ): Promise<void>;
  track(channel: Channel, secret?: string): Promise<void>;
  test(channel: Channel): Promise<void>;
  resend(channel: Channel): Promise<void>;
  review(command: Version, action: "dismiss" | "retry"): Promise<void>;
  audit(action: Mutation["action"], subject: string): Promise<void>;
}
export type Session = <T>(
  tenant: string,
  write: boolean,
  work: (store: Store) => Promise<T>,
) => Promise<T>;
export interface Queue {
  claim(): Promise<Shipment | undefined>;
  finish(job: Shipment, resolution: Resolution): Promise<void>;
}
export type { Notice };
