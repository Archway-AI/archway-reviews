/**
 * Sends ratings and widget data to the Archway Shopify app, which holds the store's access and writes them to
 * Shopify. Used instead of `createHostGraphqlRatingAdapter` when Reviews has no access of its own.
 */
import { createHmac, randomBytes } from "node:crypto";
import { readBoundedJson } from "./bounded-response.ts";
import {
  HostAdapterError,
  toShopifyGid,
  type HostGraphqlRatingAdapterDeps,
} from "./host-rating-adapters.ts";
import type { RatingSyncServiceDeps } from "./rating-sync.ts";

/** Wire contract shared with `archway-shopify-app` `src/reviews-ratings-writer.ts`. */
export const SHELL_RATINGS_PATH = "/v1/host/reviews/product-metafields";
const SIGNATURE_CONTEXT = "shopify-shell-reviews-ratings-v1";

/**
 * Longer than the app's slowest answer (a token refresh and three Shopify calls, 8 s each), so a write that is
 * still on its way cannot land after a newer one.
 */
const TIMEOUT_MS = 45_000;
const OUTAGE_RETRY_MS = 60_000;
const REFUSAL_RETRY_MS = 15 * 60_000;
const MAX_RESPONSE_BYTES = 4 * 1024;

export interface ShellShop {
  readonly shopDomain: string;
  readonly shopId: string;
}

export interface ShellRatingAdapterDeps {
  readonly appOrigin: string;
  readonly secret: string;
  readonly now: () => Date;
  /** Null when the tenant has no installed store that the app knows by its shop ID. */
  readonly resolveShop: (tenantId: string) => Promise<ShellShop | null>;
  readonly loadWidgetPayload: NonNullable<HostGraphqlRatingAdapterDeps["loadWidgetPayload"]>;
  readonly fetchImpl?: typeof fetch;
}

export function signShellRatingsRequest(
  secret: string,
  input: { readonly timestamp: string; readonly nonce: string; readonly rawBody: string },
): string {
  const mac = createHmac("sha256", secret)
    .update(
      [
        SIGNATURE_CONTEXT,
        "POST",
        SHELL_RATINGS_PATH,
        input.timestamp,
        input.nonce,
        input.rawBody,
      ].join("\n"),
    )
    .digest("hex");
  return `v2=${mac}`;
}

function outage(code: string, message: string, retryAfter?: string | null): HostAdapterError {
  const seconds = Number(retryAfter);
  return new HostAdapterError(code, message, undefined, {
    throttled: true,
    retryAfterMs: seconds > 0 ? seconds * 1000 : OUTAGE_RETRY_MS,
  });
}

export function createShellRatingAdapter(deps: ShellRatingAdapterDeps) {
  const fetchImpl = deps.fetchImpl ?? fetch;
  /** Tenant -> when to ask again. Kept until a write succeeds, so `isRefused` holds between tries. */
  const refusedUntil = new Map<string, number>();

  function refuse(tenantId: string): false {
    refusedUntil.set(tenantId, deps.now().getTime() + REFUSAL_RETRY_MS);
    return false;
  }

  /** Resolves to false when nothing was written, so the caller keeps the job open. */
  async function send(
    tenantId: string,
    productId: string,
    loadWrite: () => Promise<Record<string, unknown>>,
    confirmSend: (() => Promise<boolean>) | undefined,
  ): Promise<boolean> {
    if ((refusedUntil.get(tenantId) ?? 0) > deps.now().getTime()) return false;
    const numericId = toShopifyGid("Product", productId).slice("gid://shopify/Product/".length);
    const shop = await deps.resolveShop(tenantId);
    if (!shop) return refuse(tenantId);
    const write = await loadWrite();
    if (confirmSend && !(await confirmSend())) return false;

    const rawBody = JSON.stringify({ ...shop, productId: numericId, write });
    const timestamp = String(Math.floor(deps.now().getTime() / 1000));
    const nonce = randomBytes(16).toString("hex");
    let response: Response;
    try {
      response = await fetchImpl(`${deps.appOrigin}${SHELL_RATINGS_PATH}`, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: {
          "content-type": "application/json",
          "x-archway-timestamp": timestamp,
          "x-archway-nonce": nonce,
          "x-archway-signature": signShellRatingsRequest(deps.secret, {
            timestamp,
            nonce,
            rawBody,
          }),
        },
        body: rawBody,
      });
    } catch {
      throw outage("network_error", "The Shopify app did not answer");
    }
    const body = (await readBoundedJson(response, MAX_RESPONSE_BYTES)) as
      { readonly status?: unknown } | null | undefined;
    // 401 and 404 mean the two services are set up differently, which no other product would survive.
    if (response.status >= 500 || [401, 404, 429].includes(response.status)) {
      throw outage(
        "shell_unavailable",
        `The Shopify app answered ${response.status}`,
        response.headers.get("retry-after"),
      );
    }
    if (!response.ok) {
      throw new HostAdapterError("shell_rejected", `The Shopify app answered ${response.status}`);
    }
    if (body?.status === "refused") return refuse(tenantId);
    // A product the store no longer has needs no rating, so its jobs are finished.
    if (body?.status !== "written" && body?.status !== "product_missing") {
      throw new HostAdapterError("invalid_response", "The Shopify app gave an unknown answer");
    }
    refusedUntil.delete(tenantId);
    return true;
  }

  return {
    /** The store has not given permission, or is not linked to the app, as of the last try. */
    isRefused: (tenantId: string): boolean => refusedUntil.has(tenantId),
    toRatingSyncDeps: (): Required<
      Pick<RatingSyncServiceDeps, "writeHostMetafields" | "writeWidgetMetafield">
    > => ({
      writeHostMetafields: ({ tenantId, productId, ratingJson, ratingCount }, options) =>
        send(
          tenantId,
          productId,
          async () => ({ kind: "rating", ratingJson, ratingCount }),
          options?.confirmSend,
        ),
      writeWidgetMetafield: ({ tenantId, productId, confirmSend }) =>
        send(
          tenantId,
          productId,
          async () => ({
            kind: "widget",
            value: await deps.loadWidgetPayload({ tenantId, productId }),
          }),
          confirmSend,
        ),
    }),
  };
}
