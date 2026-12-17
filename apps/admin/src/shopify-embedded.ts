import { createReviewsAdminClient, type ReviewsAdminClient } from "./client.ts";

/** Pass () => shopify.idToken() from App Bridge 4. The BFF owns all server credentials. */
export function createShopifyEmbeddedAdminClient(options: {
  readonly bffBaseUrl: string;
  readonly getSessionToken: () => Promise<string>;
  readonly fetchImpl?: typeof fetch;
}): ReviewsAdminClient {
  const url = new URL(options.bffBaseUrl);
  const localHttp = url.protocol === "http:" && url.hostname === "localhost";
  if (
    (url.protocol !== "https:" && !localHttp) ||
    url.username ||
    url.password ||
    url.href.includes("?") ||
    url.href.includes("#")
  ) {
    throw new Error("Expected an HTTPS BFF base URL (HTTP allowed only on localhost)");
  }

  return createReviewsAdminClient({
    baseUrl: url.href,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    async getHeaders() {
      const token = (await options.getSessionToken()).trim();
      if (!token) throw new Error("Missing Shopify session token");
      return { authorization: `Bearer ${token}` };
    },
  });
}
