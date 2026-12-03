import { lookup as dnsLookup } from "node:dns";
import type { LookupAddress } from "node:dns";
import { BlockList, isIP } from "node:net";

// Lecture 30: outbound destination policy (SSRF defense). Applied twice:
//   1. checkUrl() when a subscription is created and again before each send (string level);
//   2. pinnedLookup() INSIDE the connection: the exact address that will be dialed is checked, so a
//      hostname that resolves (or later re-resolves: DNS rebinding) to an internal address is refused.
// Redirects are never followed (the transport treats 3xx as a terminal failure).
//
// `allowLoopbackHttp` is the FIXTURE-ONLY escape hatch for local mock subscribers: it permits plain http
// and loopback addresses, nothing else (private ranges, link-local and metadata stay blocked). The
// config parser refuses it when APP_ENV=production.

export interface DestinationPolicy {
  allowLoopbackHttp: boolean;
}
export const PRODUCTION_POLICY: DestinationPolicy = { allowLoopbackHttp: false };

const blocked = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blocked.addSubnet(net, prefix, "ipv4");
for (const [net, prefix] of [
  ["::", 128], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["100::", 64], ["2001::", 23], ["2001:db8::", 32],
  ["2002::", 16], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8],
] as const) blocked.addSubnet(net, prefix, "ipv6");
const loopback = new BlockList();
loopback.addSubnet("127.0.0.0", 8, "ipv4");
loopback.addAddress("::1", "ipv6");

/** true = this literal address may NOT be dialed under `policy`. Unknown syntax is blocked. */
export function isBlockedAddress(address: string, policy: DestinationPolicy): boolean {
  let ip = address.replace(/^\[|\]$/g, "");
  let family = isIP(ip);
  if (family === 0) return true;
  // IPv4-mapped IPv6 (::ffff:10.0.0.1 or ::ffff:a00:1) is the IPv4 address in disguise.
  const mapped = /^::ffff:(.+)$/i.exec(ip);
  if (family === 6 && mapped) {
    const tail = mapped[1]!;
    if (isIP(tail) === 4) ip = tail;
    else {
      const m = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(tail);
      if (!m) return true;
      const hi = parseInt(m[1]!, 16), lo = parseInt(m[2]!, 16);
      ip = `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
    }
    family = 4;
  }
  const type = family === 4 ? "ipv4" : "ipv6";
  if (loopback.check(ip, type)) return !policy.allowLoopbackHttp;
  return blocked.check(ip, type);
}

export type UrlCheck = { ok: true; url: URL } | { ok: false; reason: string };

export function checkUrl(raw: string, policy: DestinationPolicy): UrlCheck {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "invalid-url" };
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && policy.allowLoopbackHttp)) return { ok: false, reason: "scheme" };
  if (url.username || url.password) return { ok: false, reason: "credentials-in-url" };
  if (raw.length > 2048) return { ok: false, reason: "too-long" };
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (host === "" || /^localhost$/i.test(host) && !policy.allowLoopbackHttp) return { ok: false, reason: "host" };
  if (isIP(host) !== 0 && isBlockedAddress(host, policy)) return { ok: false, reason: "blocked-address" };
  return { ok: true, url };
}

export class BlockedDestinationError extends Error {
  constructor() {
    super("destination address is not allowed");
    this.name = "BlockedDestinationError";
  }
}

export type Resolver = (host: string) => Promise<LookupAddress[]>;
export const systemResolver: Resolver = (host) =>
  new Promise((resolve, reject) => dnsLookup(host, { all: true, verbatim: true }, (err, addrs) => (err ? reject(err) : resolve(addrs))));

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

// A `lookup` for http(s).request: resolves, refuses if ANY returned address is blocked (an attacker
// controlling DNS could otherwise mix one public and one internal answer), and hands the socket only the
// validated addresses. Node never calls lookup for an IP literal, so checkUrl() covers those.
export function pinnedLookup(policy: DestinationPolicy, resolver: Resolver = systemResolver) {
  return (host: string, options: { all?: boolean }, cb: LookupCallback): void => {
    resolver(host).then(
      (addrs) => {
        if (addrs.length === 0 || addrs.some((a) => isBlockedAddress(a.address, policy))) return cb(new BlockedDestinationError(), "");
        if (options.all) cb(null, addrs);
        else cb(null, addrs[0]!.address, addrs[0]!.family);
      },
      (err: NodeJS.ErrnoException) => cb(err, ""),
    );
  };
}
