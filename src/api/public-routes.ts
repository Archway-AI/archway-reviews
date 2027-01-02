import { trimTrailingSlashes } from "../domain/base-url.ts";

/**
 * Every public storefront route, the one table that dispatch (`src/api/app.ts`) and browser CORS
 * (`src/runtime/server.ts`) both read. Each route answers at `/v1/:publicKey/<path>` and at its
 * alias `/v1/public/:publicKey/<path>`, with the same handler, methods, preflight, rate limits and
 * cache headers, because both spellings resolve to the same row here.
 */

/** The handler that owns a storefront route and method. */
export type StorefrontHandler =
  | "read"
  | "collection"
  | "helpfulness"
  | "qa"
  | "custom-questions"
  | "product-groups"
  | "store-reviews"
  | "telemetry";

export type StorefrontMethod = "GET" | "POST";

export interface StorefrontRoute {
  /** The path after the key. `:name` is one non-empty segment. */
  readonly path: string;
  readonly methods: Readonly<Partial<Record<StorefrontMethod, StorefrontHandler>>>;
}

export const STOREFRONT_ROUTES: readonly StorefrontRoute[] = [
  { path: "reviews", methods: { GET: "read", POST: "collection" } },
  { path: "reviews/:reviewId", methods: { GET: "read" } },
  { path: "reviews/:reviewId/media", methods: { POST: "collection" } },
  { path: "reviews/:reviewId/vote", methods: { POST: "helpfulness" } },
  { path: "reviews/:reviewId/report", methods: { POST: "helpfulness" } },
  { path: "media/:mediaId", methods: { GET: "read" } },
  { path: "products/ratings-batch", methods: { POST: "read" } },
  { path: "products/:productId/reviews", methods: { GET: "read" } },
  { path: "products/:productId/qa", methods: { GET: "qa" } },
  { path: "products/:productId/questions", methods: { POST: "qa" } },
  { path: "products/:productId/attributes", methods: { GET: "qa" } },
  { path: "products/:productId/summary-ai", methods: { GET: "qa" } },
  { path: "products/:productId/topics", methods: { GET: "qa" } },
  { path: "products/:productId/fit-evidence", methods: { GET: "qa" } },
  { path: "products/:productId/custom-questions", methods: { GET: "custom-questions" } },
  { path: "products/:productId/attribute-summary", methods: { GET: "custom-questions" } },
  { path: "products/:productId/group-rollup", methods: { GET: "product-groups" } },
  { path: "products/:productId/group-reviews", methods: { GET: "product-groups" } },
  { path: "store-reviews", methods: { GET: "store-reviews", POST: "store-reviews" } },
  { path: "telemetry", methods: { POST: "telemetry" } },
];

/**
 * First segments after `/v1/` that name another route family, never a public key, so no admin,
 * config, webhook or signed-link route can match a storefront row or get `Access-Control-Allow-Origin: *`.
 */
const RESERVED_SEGMENTS: ReadonlySet<string> = new Set([
  "admin",
  "auth",
  "checkout-blocks",
  "collect",
  "config",
  "customer-account",
  "feeds",
  "host",
  "import",
  "mcp",
  "public",
  "sample",
  "shopify",
  "unsubscribe",
  "verify-review",
  "webhooks",
]);

const ROUTE_SEGMENTS = STOREFRONT_ROUTES.map((route) => ({
  route,
  segments: route.path.split("/"),
}));

export interface StorefrontMatch {
  readonly route: StorefrontRoute;
  /** The key segment as sent, still percent-encoded. */
  readonly publicKey: string;
  /** `/v1/:publicKey/<rest>`, without a trailing slash. */
  readonly canonicalPath: string;
  /** `/v1/public/:publicKey/<rest>`, without a trailing slash. */
  readonly aliasPath: string;
  /** Whether the request used the `/v1/public/` spelling. */
  readonly alias: boolean;
}

/** The storefront row a path names in either spelling, or null for every other path. */
export function matchStorefrontRoute(pathname: string): StorefrontMatch | null {
  const parts = trimTrailingSlashes(pathname).split("/");
  if (parts[0] !== "" || parts[1] !== "v1") return null;
  const alias = parts[2] === "public";
  const publicKey = parts[alias ? 3 : 2];
  if (!publicKey || RESERVED_SEGMENTS.has(publicKey)) return null;
  const rest = parts.slice(alias ? 4 : 3);
  if (rest.some((part) => part === "")) return null;
  const found = ROUTE_SEGMENTS.find(
    ({ segments }) =>
      segments.length === rest.length &&
      segments.every((segment, i) => segment.startsWith(":") || segment === rest[i]),
  );
  if (!found) return null;
  const tail = rest.join("/");
  return {
    route: found.route,
    publicKey,
    canonicalPath: `/v1/${publicKey}/${tail}`,
    aliasPath: `/v1/public/${publicKey}/${tail}`,
    alias,
  };
}

/** A storefront path in its canonical `/v1/:publicKey/...` spelling; any other path as given. */
export function canonicalStorefrontPath(pathname: string): string {
  return matchStorefrontRoute(pathname)?.canonicalPath ?? pathname;
}

/** The same request at another path: method, headers, body and abort signal carry over. */
export function withPathname(request: Request, pathname: string): Request {
  const url = new URL(request.url);
  url.pathname = pathname;
  return new Request(url, {
    method: request.method,
    headers: request.headers,
    signal: request.signal,
    ...(request.body ? { body: request.body, duplex: "half" } : {}),
  } as RequestInit);
}

/** The handler for a method on a matched route, or null when the route does not take it. */
export function storefrontHandler(
  match: StorefrontMatch,
  method: string,
): StorefrontHandler | null {
  return match.route.methods[method as StorefrontMethod] ?? null;
}

/** `Access-Control-Allow-Methods` for a route's preflight, e.g. `GET, POST, OPTIONS`. */
export function storefrontAllowMethods(route: StorefrontRoute): string {
  return [...Object.keys(route.methods), "OPTIONS"].join(", ");
}
