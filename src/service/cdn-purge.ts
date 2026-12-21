import { cancelBody, readBoundedJson } from "./bounded-response.ts";
import type { RatingSyncServiceDeps } from "./rating-sync.ts";
import { trimTrailingSlashes } from "../domain/base-url.ts";

const MAX_PURGE_RESPONSE_BYTES = 1024 * 1024;

export type CdnPurgeConfig = (
  | { readonly provider: "cloudflare"; readonly zoneId: string; readonly apiToken: string }
  | { readonly provider: "fastly"; readonly serviceId: string; readonly apiKey: string }
) & { readonly endpoint?: string };

export type CdnPurgeAdapterDeps = CdnPurgeConfig & {
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
};

export function validateCdnPurgeConfig(config: CdnPurgeConfig): void {
  const cf = config.provider === "cloudflare";
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(cf ? config.zoneId : config.serviceId)) {
    throw new Error(cf ? "Invalid CDN_CLOUDFLARE_ZONE_ID" : "Invalid CDN_FASTLY_SERVICE_ID");
  }
  if (!/^[!-~]+$/.test(cf ? config.apiToken : config.apiKey)) {
    throw new Error(cf ? "Invalid CDN_CLOUDFLARE_API_TOKEN" : "Invalid CDN_FASTLY_API_KEY");
  }
  const raw = config.endpoint;
  if (raw === undefined) return;
  const url = URL.parse(raw);
  if (
    !url ||
    !/^https?:\/\/[^/]/i.test(raw) ||
    /[?#\s\\]/.test(raw) ||
    /^https?:\/\/[^/]*@/i.test(raw) ||
    url.username ||
    url.password ||
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
  ) {
    throw new Error(cf ? "Invalid CDN_CLOUDFLARE_ENDPOINT" : "Invalid CDN_FASTLY_ENDPOINT");
  }
}

export function createCdnPurgeAdapter(config: CdnPurgeAdapterDeps) {
  validateCdnPurgeConfig(config);
  const fetchImpl = config.fetchImpl ?? fetch;
  const cf = config.provider === "cloudflare";
  const endpoint = trimTrailingSlashes(
    config.endpoint ?? (cf ? "https://api.cloudflare.com/client/v4" : "https://api.fastly.com"),
  );
  const url = cf
    ? `${endpoint}/zones/${config.zoneId}/purge_cache`
    : `${endpoint}/service/${config.serviceId}/purge`;
  const limit = cf ? 30 : 256;

  async function purge(keys: readonly string[]): Promise<number> {
    const unique = [...new Set(keys.filter((key) => /^[!-~]+$/.test(key) && !key.includes(",")))];
    let batches = 0;
    for (let i = 0; i < unique.length; i += limit) {
      const chunk = unique.slice(i, i + limit);
      const request: RequestInit = cf
        ? {
            headers: {
              Authorization: `Bearer ${config.apiToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ tags: chunk }),
          }
        : {
            headers: {
              "Fastly-Key": config.apiKey,
              "Surrogate-Key": chunk.join(" "),
              Accept: "application/json",
            },
          };
      let response: Response;
      try {
        response = await fetchImpl(url, {
          ...request,
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(config.timeoutMs ?? 15_000),
        });
      } catch {
        throw new Error(`${config.provider} purge request failed`);
      }
      if (!response.ok) {
        await cancelBody(response);
        throw new Error(`${config.provider} purge returned HTTP ${response.status}`);
      }
      if (!cf) await cancelBody(response);
      else {
        const body = await readBoundedJson(response, MAX_PURGE_RESPONSE_BYTES);
        if (!body || typeof body !== "object" || !("success" in body) || body.success !== true)
          throw new Error("Cloudflare purge was not confirmed");
      }
      batches++;
    }
    return batches;
  }
  return {
    purge,
    toPurgeCdnCallback(): NonNullable<RatingSyncServiceDeps["purgeCdn"]> {
      return Object.assign(
        async (keys: readonly string[]) => {
          await purge(keys);
        },
        { maxTagsPerRequest: limit },
      );
    },
  };
}
