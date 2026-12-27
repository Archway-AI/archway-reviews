import { lookup as dnsLookup } from "node:dns/promises";
import { request as nodeHttpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import {
  allResolvedIpsArePublic,
  deliveryRetryAfter,
  type RetryAfter,
} from "../domain/outbound-webhooks.ts";

export async function defaultResolveHostIps(hostname: string): Promise<readonly string[]> {
  if (isIP(hostname) !== 0) return [hostname];
  const entries = await dnsLookup(hostname, { all: true, verbatim: true });
  return entries.map((entry) => entry.address);
}

export function selectPinnedIp(ips: readonly string[]): string | undefined {
  return allResolvedIpsArePublic(ips) ? ips[0] : undefined;
}

/** One tenant batch only. Share an outstanding lookup, never a completed DNS answer. */
export function createDispatchLookup(
  resolveHostIps: typeof defaultResolveHostIps,
  timeoutMs: number,
): typeof defaultResolveHostIps {
  const pending = new Map<string, Promise<readonly string[]>>();
  return (hostname) => {
    const active = pending.get(hostname);
    if (active) return active;
    let timer: ReturnType<typeof setTimeout>;
    const lookup = new Promise<readonly string[]>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("timeout")), timeoutMs);
      // A late OS result cannot reopen a timed-out promise or start an HTTP request.
      resolveHostIps(hostname).then(resolve, reject);
    }).finally(() => {
      clearTimeout(timer);
      pending.delete(hostname);
    });
    pending.set(hostname, lookup);
    return lookup;
  };
}

export function pinnedLookup(pinnedIp: string): LookupFunction {
  const family = pinnedIp.includes(":") ? 6 : 4;
  return (_host, opts, cb) => {
    if (opts?.all) cb(null, [{ address: pinnedIp, family }]);
    else cb(null, pinnedIp, family);
  };
}

export interface PinnedHttpsRequest {
  readonly url: URL;
  readonly pinnedIp: string;
  /** Defaults to POST. A GET sends no body and no content-length. */
  readonly method?: "GET" | "POST";
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly timeoutMs: number;
}
export type PinnedHttpsTransport = (
  request: PinnedHttpsRequest,
) => Promise<{ status: number; retryAfter?: RetryAfter }>;

export function createPinnedHttpsTransport(
  requestImpl: typeof nodeHttpsRequest = nodeHttpsRequest,
): PinnedHttpsTransport {
  return ({ url, pinnedIp, method = "POST", headers, body, timeoutMs }) => {
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    const sendsBody = method === "POST";
    return new Promise((resolve, reject) => {
      const req = requestImpl(
        {
          protocol: "https:",
          hostname,
          port: url.port ? Number(url.port) : 443,
          path: `${url.pathname}${url.search}`,
          method,
          ...(isIP(hostname) === 0 ? { servername: hostname } : {}),
          headers: {
            ...headers,
            host: url.host,
            ...(sendsBody ? { "content-length": String(Buffer.byteLength(body, "utf8")) } : {}),
          },
          agent: false,
          timeout: timeoutMs,
          signal: AbortSignal.timeout(timeoutMs),
          lookup: pinnedLookup(pinnedIp),
        },
        (res) => {
          const status = res.statusCode ?? 0;
          const retryAfter =
            status === 429 || status === 503
              ? deliveryRetryAfter(res.headersDistinct?.["retry-after"])
              : undefined;
          res.destroy();
          resolve(retryAfter ? { status, retryAfter } : { status });
        },
      );
      req.on("timeout", () => req.destroy(new Error("timeout")));
      req.on("error", reject);
      if (sendsBody) req.end(body);
      else req.end();
    });
  };
}
