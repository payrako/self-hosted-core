import { isIP } from "node:net";
import ipaddr from "ipaddr.js";
export function publicAddress(value: string) {
  if (!isIP(value)) return false;
  const parsed = ipaddr.parse(value);
  if (parsed.range() !== "unicast") return false;
  if (parsed.kind() === "ipv4") return true;
  const v6 = parsed as ipaddr.IPv6;
  return (
    v6.match(ipaddr.IPv6.parse("2000::"), 3) &&
    !v6.match(ipaddr.IPv6.parse("2001::"), 23) &&
    !v6.match(ipaddr.IPv6.parse("3fff::"), 20)
  );
}
