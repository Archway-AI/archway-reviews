import { lookup as dnsLookup } from "node:dns/promises";
import { isIP, type LookupFunction } from "node:net";
import { allResolvedIpsArePublic } from "../domain/outbound-webhooks.ts";

export async function defaultResolveHostIps(hostname: string): Promise<readonly string[]> {
  if (isIP(hostname) !== 0) return [hostname];
  const entries = await dnsLookup(hostname, { all: true, verbatim: true });
  return entries.map((entry) => entry.address);
}

export function selectPinnedIp(ips: readonly string[]): string | undefined {
  return allResolvedIpsArePublic(ips) ? ips[0] : undefined;
}

export function pinnedLookup(pinnedIp: string): LookupFunction {
  const family = pinnedIp.includes(":") ? 6 : 4;
  return (_host, opts, cb) => {
    if (opts?.all) cb(null, [{ address: pinnedIp, family }]);
    else cb(null, pinnedIp, family);
  };
}
