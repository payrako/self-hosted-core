import type { Provider } from "../domain/channel";
export type Incoming = {
  provider: Provider;
  channel: string;
  raw: Buffer;
  contentType: string;
  headers: Readonly<Record<string, string | string[] | undefined>>;
};
export type Receive = (input: Incoming) => Promise<void>;
export class Receipts {
  constructor(private readonly receive: Receive) {}
  async accept(input: Incoming) {
    await this.receive(input);
    return { ok: true };
  }
}
