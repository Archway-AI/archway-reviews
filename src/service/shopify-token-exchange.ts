// Shopify OAuth token exchange for Managed Installs: an App Bridge session token becomes an offline
// Admin API token, and the shop's numeric id is read back with that token. Also writes the
// storefront config metafield the theme app extension reads, so a new install needs no pasted key.
import {
  err,
  ok,
  parseShopDomain,
  Secret,
  SHOPIFY_DEPLOYMENT,
  shopIdFromGid,
  type Result,
  type ShopDomain,
  type ShopId,
  type TokenRecord,
} from "@archwayai/host-kit";
import { isRecord } from "../domain/policy.ts";
import { cancelBody, readBoundedJson } from "./bounded-response.ts";
import {
  assertNoUserErrors,
  DEFAULT_ADMIN_API_VERSION,
  HostAdapterError,
  METAFIELDS_SET_MUTATION,
  parseWebEndpoint,
  postAdminGraphql,
  WIDGET_NAMESPACE,
  type HostShopSession,
} from "./host-rating-adapters.ts";

export const TOKEN_EXCHANGE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:token-exchange";
export const ID_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:id-token";
export const OFFLINE_ACCESS_TOKEN_TYPE = "urn:shopify:params:oauth:token-type:offline-access-token";
export const STOREFRONT_CONFIG_KEY = "storefront_config";

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TOKEN_RESPONSE_BYTES = 64 * 1024;
const MAX_TOKEN_CHARS = 4096;
const SHOP_ID_QUERY = "query ArchwayShopId { shop { id } }";
/** Needs `read_users`; a shop without it, or a plan without staff, answers no owner. */
export const ACCOUNT_OWNER_QUERY = `query ArchwayAccountOwner {
  staffMembers(first: 1, query: "is_account_owner:true") { nodes { id isShopOwner } }
}`;
const PUBLIC_KEY = /^pk_[\w-]{8,128}$/;

export type TokenExchangeError =
  | "invalid_shop"
  | "invalid_origin"
  | "exchange_refused"
  | "exchange_unavailable"
  | "invalid_response"
  | "shop_lookup_failed";

/** An offline Admin API token for one shop. `expiry` is set only for an expiring token. */
export interface ShopifyOfflineToken {
  readonly shop: ShopDomain;
  readonly shopId: ShopId;
  /** The store owner's numeric Shopify user id, or `null` when Shopify would not say. */
  readonly accountOwnerUserId: string | null;
  readonly accessToken: Secret;
  readonly scopes: readonly string[];
  readonly expiry?: {
    readonly expiresAt: Date;
    readonly refreshToken: Secret;
    readonly refreshTokenExpiresAt: Date;
  };
}

interface ShopAdminTarget {
  readonly shopDomain: string;
  readonly apiVersion?: string;
  readonly fetchImpl?: typeof fetch;
  /**
   * Replaces `https://<shop>` for a local test server: an HTTPS origin, or HTTP on loopback.
   * Production leaves it unset, so requests only reach the verified `*.myshopify.com` host.
   */
  readonly baseOrigin?: string;
  readonly timeoutMs?: number;
}

export interface ShopifyTokenExchangeInput extends ShopAdminTarget {
  /** A verified App Bridge session token (the `id_token` Shopify exchanges). */
  readonly sessionToken: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly now?: () => Date;
}

function adminOrigin(shop: ShopDomain, baseOrigin: string | undefined): string | null {
  if (baseOrigin === undefined) return `https://${shop}`;
  const url = parseWebEndpoint(baseOrigin);
  return url && url.pathname === "/" && !url.search ? url.origin : null;
}

function adminSession(origin: string, accessToken: string): HostShopSession {
  return { graphqlEndpoint: `${origin}/admin/api/{version}/graphql.json`, accessToken };
}

const positiveSeconds = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

const tokenText = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= MAX_TOKEN_CHARS;

function parseTokenResponse(
  body: unknown,
  requestedAt: Date,
): Omit<ShopifyOfflineToken, "shop" | "shopId" | "accountOwnerUserId"> | null {
  if (!isRecord(body)) return null;
  const { access_token, scope, expires_in, refresh_token, refresh_token_expires_in } = body;
  if (!tokenText(access_token) || typeof scope !== "string") return null;
  const token = {
    accessToken: new Secret(access_token),
    scopes: [...new Set(scope.split(",").map((entry) => entry.trim()))].filter(Boolean),
  };
  if (expires_in === undefined && refresh_token === undefined) return token;
  if (
    !positiveSeconds(expires_in) ||
    !tokenText(refresh_token) ||
    !positiveSeconds(refresh_token_expires_in)
  )
    return null;
  const at = requestedAt.getTime();
  return {
    ...token,
    expiry: {
      expiresAt: new Date(at + expires_in * 1000),
      refreshToken: new Secret(refresh_token),
      refreshTokenExpiresAt: new Date(at + refresh_token_expires_in * 1000),
    },
  };
}

async function readShopId(
  fetchImpl: typeof fetch,
  session: HostShopSession,
  apiVersion: string,
  timeoutMs: number,
): Promise<ShopId | null> {
  const data = await postAdminGraphql<{ readonly shop?: { readonly id?: unknown } | null }>(
    fetchImpl,
    session,
    apiVersion,
    SHOP_ID_QUERY,
    {},
    timeoutMs,
  );
  const gid = data.shop?.id;
  const shopId = typeof gid === "string" ? shopIdFromGid(gid) : null;
  return shopId?.ok ? shopId.value : null;
}

const STAFF_MEMBER_GID = /^gid:\/\/shopify\/StaffMember\/([1-9]\d{0,19})$/;

/** Any failure, a missing scope included, is "unknown owner": the exchange never fails on it. */
async function readAccountOwnerUserId(
  fetchImpl: typeof fetch,
  session: HostShopSession,
  apiVersion: string,
  timeoutMs: number,
): Promise<string | null> {
  try {
    const data = await postAdminGraphql<{
      readonly staffMembers?: {
        readonly nodes?: readonly { readonly id?: unknown; readonly isShopOwner?: unknown }[];
      } | null;
    }>(fetchImpl, session, apiVersion, ACCOUNT_OWNER_QUERY, {}, timeoutMs);
    const owner = data.staffMembers?.nodes?.[0];
    const id = typeof owner?.id === "string" ? STAFF_MEMBER_GID.exec(owner.id)?.[1] : undefined;
    return owner?.isShopOwner === true && id ? id : null;
  } catch {
    return null;
  }
}

/**
 * Exchanges a verified App Bridge session token for an offline Admin API token, then reads the
 * shop's numeric id and, when Shopify allows it, the store owner's user id with it. No token value
 * ever reaches an error or a log.
 */
export async function exchangeShopifySessionToken(
  input: ShopifyTokenExchangeInput,
): Promise<Result<ShopifyOfflineToken, TokenExchangeError>> {
  const shop = parseShopDomain(input.shopDomain);
  if (!shop.ok) return err("invalid_shop");
  const origin = adminOrigin(shop.value, input.baseOrigin);
  if (!origin) return err("invalid_origin");
  const fetchImpl = input.fetchImpl ?? fetch;
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const requestedAt = input.now?.() ?? new Date();

  let response: Response;
  try {
    response = await fetchImpl(`${origin}/admin/oauth/access_token`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        client_id: input.clientId,
        client_secret: input.clientSecret,
        grant_type: TOKEN_EXCHANGE_GRANT_TYPE,
        subject_token: input.sessionToken,
        subject_token_type: ID_TOKEN_TYPE,
        requested_token_type: OFFLINE_ACCESS_TOKEN_TYPE,
        // An expiring offline token with a refresh token, which Shopify requires of new apps.
        expiring: 1,
      }),
    });
  } catch {
    return err("exchange_unavailable");
  }
  if (!response.ok) {
    await cancelBody(response);
    return err(
      response.status === 429 || response.status >= 500
        ? "exchange_unavailable"
        : "exchange_refused",
    );
  }
  const token = parseTokenResponse(
    await readBoundedJson(response, MAX_TOKEN_RESPONSE_BYTES),
    requestedAt,
  );
  if (!token) return err("invalid_response");

  const session = adminSession(origin, token.accessToken.reveal());
  const apiVersion = input.apiVersion ?? DEFAULT_ADMIN_API_VERSION;
  let shopId: ShopId | null;
  try {
    shopId = await readShopId(fetchImpl, session, apiVersion, timeoutMs);
  } catch {
    shopId = null;
  }
  if (!shopId) return err("shop_lookup_failed");
  const accountOwnerUserId = await readAccountOwnerUserId(
    fetchImpl,
    session,
    apiVersion,
    timeoutMs,
  );
  return ok({ ...token, shop: shop.value, shopId, accountOwnerUserId });
}

/** The custody record for an exchanged token. `grantId` must be new for every exchange. */
export function offlineTokenRecord(
  token: ShopifyOfflineToken,
  grantId: string,
  obtainedAt: Date,
): TokenRecord {
  const base = {
    shop: token.shop,
    host: "shopify",
    deployment: SHOPIFY_DEPLOYMENT,
    accessToken: token.accessToken,
    scopes: token.scopes,
    obtainedAt,
    grantId,
  } as const;
  return token.expiry
    ? { ...base, mode: "expiring", ...token.expiry }
    : { ...base, mode: "non-expiring" };
}

export interface StorefrontConfigSyncInput extends ShopAdminTarget {
  readonly accessToken: string;
  readonly publicKey: string;
  /** The origin storefront blocks call for public reads, such as `https://reviews.example.com`. */
  readonly apiOrigin: string;
  /** The numeric shop id when known; otherwise it is read with `shop { id }`. */
  readonly shopId?: string;
}

/**
 * Writes `$app:archway_reviews.storefront_config` = `{ publicKey, apiOrigin }` on the shop, so the
 * theme blocks render without a merchant pasting the key. Throws `HostAdapterError` on failure.
 */
export async function syncShopStorefrontConfigMetafield(
  input: StorefrontConfigSyncInput,
): Promise<void> {
  const shop = parseShopDomain(input.shopDomain);
  const origin = shop.ok ? adminOrigin(shop.value, input.baseOrigin) : null;
  if (!origin) throw new HostAdapterError("invalid_endpoint", "Invalid shop domain");
  const apiOrigin = parseWebEndpoint(input.apiOrigin);
  if (!apiOrigin || apiOrigin.pathname !== "/" || apiOrigin.search) {
    throw new HostAdapterError("invalid_payload", "apiOrigin must be an HTTPS origin");
  }
  if (!PUBLIC_KEY.test(input.publicKey)) {
    throw new HostAdapterError("invalid_payload", "Invalid public key");
  }
  const fetchImpl = input.fetchImpl ?? fetch;
  const apiVersion = input.apiVersion ?? DEFAULT_ADMIN_API_VERSION;
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const session = adminSession(origin, input.accessToken);
  const known =
    input.shopId === undefined ? null : shopIdFromGid(`gid://shopify/Shop/${input.shopId}`);
  if (known && !known.ok) throw new HostAdapterError("invalid_payload", "Invalid shop id");
  const shopId = known?.ok
    ? known.value
    : await readShopId(fetchImpl, session, apiVersion, timeoutMs);
  if (!shopId) throw new HostAdapterError("invalid_response", "Shop id lookup failed");

  const data = await postAdminGraphql<{
    readonly metafieldsSet?: Parameters<typeof assertNoUserErrors>[1];
  }>(
    fetchImpl,
    session,
    apiVersion,
    METAFIELDS_SET_MUTATION,
    {
      metafields: [
        {
          ownerId: `gid://shopify/Shop/${shopId}`,
          namespace: WIDGET_NAMESPACE,
          key: STOREFRONT_CONFIG_KEY,
          type: "json",
          value: JSON.stringify({ publicKey: input.publicKey, apiOrigin: apiOrigin.origin }),
        },
      ],
    },
    timeoutMs,
  );
  assertNoUserErrors("metafieldsSet", data.metafieldsSet);
}
