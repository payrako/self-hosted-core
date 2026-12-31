export { Receipts } from "./application/receipts";
export { deliveries, observations } from "./domain/delivery";
export { Notifications } from "./application/service";
export type { Registry, Shipment, Sender } from "./application/ports";
export {
  media,
  providers,
  topics,
  failures,
  type Notice,
} from "./domain/channel";
export function noticeContext(
  tenant: string,
  id: string,
  provider: string,
  keyVersion: number,
) {
  return {
    tenant,
    provider: "notifications:" + provider + ":" + id,
    version: keyVersion,
  };
}
