// Customer Accounts order-status block: lists the order's products with their review status and a
// "Write a review" link. Fail-open within an 800ms budget: any error, timeout or bad response
// renders nothing rather than delaying the order page. No Node APIs; pure helpers are exported
// for unit tests.
//
// FTC 16 CFR 465: the block invites every buyer equally and never shows or branches on a rating,
// so it cannot steer only happy customers toward reviewing.

import {
  apiBaseUrlSetupNotice,
  validateApiBaseUrlSetting,
  validateExtensionBaseUrl,
} from "./api-base-url.ts";
import { isRatingGatedCopy } from "./incentive-disclosure.ts";

export type OrderReviewItemStatus = "not_reviewed" | "submitted" | "published";

export interface OrderReviewItem {
  readonly productId: string;
  readonly title: string;
  readonly status: OrderReviewItemStatus;
  /** HTTPS review form link; present only while the item can still be reviewed. */
  readonly reviewUrl?: string;
}

export interface OrderReviewStatusResponse {
  readonly ok: boolean;
  readonly items: readonly OrderReviewItem[];
  /** Merchant offers an incentive for any honest review, positive or negative. */
  readonly incentiveOffered: boolean;
  readonly totalLineItems?: number;
  readonly hasMore?: boolean;
}

export interface FetchOrderReviewStatusOptions {
  readonly apiBaseUrl: string;
  readonly sessionToken: string;
  readonly orderId: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly allowLocalhost?: boolean;
  readonly allowedOrigins?: readonly string[];
  /** Accept any public HTTPS origin when `allowedOrigins` is unset. The block entry sets it. */
  readonly allowAnyHttpsOrigin?: boolean;
}

export const ORDER_REVIEWS_BUDGET_MS = 800;
const MAX_ITEMS = 50;
const MAX_PAGES = 5;
const EMPTY: OrderReviewStatusResponse = { ok: false, items: [], incentiveOffered: false };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const COLLECT_PATH = /\/v1\/collect\/[^/]+\/?$/;

/**
 * Keeps a review link only on the API's origin, at `/v1/collect/<token>` either at the root or
 * under the API's own mount path (for a self-hosted API served at `https://host/reviews`).
 */
function reviewUrlFor(raw: unknown, api: URL): string | undefined {
  if (typeof raw !== "string") return undefined;
  try {
    const url = new URL(raw);
    const match = COLLECT_PATH.exec(url.pathname);
    const prefix = match ? url.pathname.slice(0, match.index) : null;
    const mount = api.pathname.replace(/\/+$/, "");
    return url.origin === api.origin &&
      (prefix === "" || prefix === mount) &&
      !url.username &&
      !url.password
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
}

function parseItem(raw: unknown, api: URL): OrderReviewItem | null {
  if (!isRecord(raw)) return null;
  const { productId, title, status } = raw;
  if (typeof productId !== "string" || !productId || typeof title !== "string") return null;
  if (status !== "not_reviewed" && status !== "submitted" && status !== "published") return null;
  const reviewUrl = status === "not_reviewed" ? reviewUrlFor(raw.reviewUrl, api) : undefined;
  return { productId, title, status, ...(reviewUrl ? { reviewUrl } : {}) };
}

/**
 * GET `{apiBaseUrl}/v1/customer-account/orders/{orderId}/reviews` with the Customer Accounts
 * session token. Never throws; resolves to `{ ok: false, items: [] }` on any failure or once the
 * (≤800ms) budget is spent, including bodies that stall after headers.
 */
export async function fetchCustomerOrderReviewStatus({
  apiBaseUrl,
  sessionToken,
  orderId,
  timeoutMs = ORDER_REVIEWS_BUDGET_MS,
  fetchImpl = fetch,
  allowLocalhost = false,
  allowedOrigins,
  allowAnyHttpsOrigin = false,
}: FetchOrderReviewStatusOptions): Promise<OrderReviewStatusResponse> {
  try {
    const base = validateExtensionBaseUrl(apiBaseUrl, {
      allowLocalhost,
      allowedOrigins,
      allowAnyHttpsOrigin,
    });
    if (!base.ok || !sessionToken || !orderId || timeoutMs <= 0) return EMPTY;
    const api = new URL(base.baseUrl);
    const basePath =
      new URL(base.baseUrl).pathname.replace(/\/+$/, "") +
      `/v1/customer-account/orders/${encodeURIComponent(orderId)}/reviews`;
    const budget = Math.min(timeoutMs, ORDER_REVIEWS_BUDGET_MS);
    const signal = AbortSignal.timeout(budget);
    const expired = new Promise<OrderReviewStatusResponse>((resolve) => {
      signal.addEventListener("abort", () => resolve(EMPTY), { once: true });
    });
    const loadPages = (async (): Promise<OrderReviewStatusResponse> => {
      const items: OrderReviewItem[] = [];
      let incentiveOffered = false;
      let totalLineItems: number | undefined;
      let hasMore = false;
      let offset = 0;
      for (let page = 0; page < MAX_PAGES; page++) {
        const url = new URL(base.baseUrl);
        url.pathname = basePath;
        if (offset > 0) {
          url.searchParams.set("offset", String(offset));
          url.searchParams.set("limit", String(MAX_ITEMS));
        }
        const response = await fetchImpl(url.href, {
          method: "GET",
          headers: { authorization: `Bearer ${sessionToken}`, accept: "application/json" },
          redirect: "error",
          signal,
        });
        if (!response.ok)
          return page === 0
            ? EMPTY
            : {
                ok: true,
                items,
                incentiveOffered,
                ...(totalLineItems === undefined ? {} : { totalLineItems }),
                hasMore: true,
              };
        const data: unknown = await response.json();
        if (!isRecord(data) || !Array.isArray(data.items)) {
          return page === 0
            ? EMPTY
            : {
                ok: true,
                items,
                incentiveOffered,
                ...(totalLineItems === undefined ? {} : { totalLineItems }),
                hasMore: true,
              };
        }
        const parsed = data.items
          .slice(0, MAX_ITEMS)
          .map((item) => parseItem(item, api))
          .filter((item): item is OrderReviewItem => item !== null);
        items.push(...parsed);
        if (page === 0) incentiveOffered = data.incentiveOffered === true;
        if (typeof data.totalLineItems === "number" && Number.isSafeInteger(data.totalLineItems)) {
          totalLineItems = data.totalLineItems;
        }
        const next =
          typeof data.nextOffset === "number" &&
          Number.isSafeInteger(data.nextOffset) &&
          data.nextOffset > offset
            ? data.nextOffset
            : null;
        hasMore = data.hasMore === true && next !== null;
        if (!hasMore || next === null) break;
        offset = next;
      }
      return {
        ok: true,
        items,
        incentiveOffered,
        ...(totalLineItems === undefined ? {} : { totalLineItems }),
        ...(hasMore ? { hasMore } : {}),
      };
    })();
    return await Promise.race([loadPages, expired]);
  } catch {
    return EMPTY;
  }
}

/** Strips real HTML tags and comments (handling quoted attributes with `>`) while keeping math like `<5 µm / >10 L/min`. */
function stripHtmlTags(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (text.startsWith("<!--", i)) {
      const end = text.indexOf("-->", i + 4);
      if (end === -1) break;
      i = end + 3;
      continue;
    }
    if (text[i] === "<" && /^<\/?[a-zA-Z][a-zA-Z0-9-]*(?=[\s/>])/.test(text.slice(i))) {
      let j = i + 1;
      let quote: string | null = null;
      while (j < text.length) {
        const ch = text[j] as string;
        if (quote !== null) {
          if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === ">") {
          break;
        }
        j += 1;
      }
      if (j < text.length && text[j] === ">") {
        i = j + 1;
        continue;
      }
    }
    out += text[i] as string;
    i += 1;
  }
  return out;
}

function plain(text: string): string {
  return stripHtmlTags(text)
    .replace(/\p{Cc}/gu, " ")
    .trim()
    .slice(0, 200);
}

export type OrderReviewsViewNode =
  | { readonly type: "heading"; readonly text: string }
  | {
      readonly type: "item";
      readonly productId: string;
      readonly title: string;
      readonly statusLabel: string;
      readonly action: { readonly label: string; readonly href: string } | null;
    }
  | { readonly type: "disclosure"; readonly text: string };

const STATUS_LABELS: Record<OrderReviewItemStatus, string> = {
  not_reviewed: "Not reviewed yet",
  submitted: "Thanks! Your review was received",
  published: "Your review is live",
};

export const DEFAULT_ORDER_REVIEWS_HEADING = "Review your order";

/** Approved neutral headings for the Customer Accounts order-review prompt (FTC 16 CFR 465). */
export const APPROVED_ORDER_REVIEWS_HEADINGS = [
  DEFAULT_ORDER_REVIEWS_HEADING,
  "Tell us what you think",
  "Share your honest review",
  "Your reviews",
  "Your order reviews",
] as const;

const APPROVED_HEADINGS_BY_LOWER = new Map<string, string>(
  APPROVED_ORDER_REVIEWS_HEADINGS.map((heading) => [heading.toLowerCase(), heading]),
);

function neutralHeading(raw: string | undefined): string {
  const cleaned = plain(raw ?? "");
  return APPROVED_HEADINGS_BY_LOWER.get(cleaned.toLowerCase()) ?? DEFAULT_ORDER_REVIEWS_HEADING;
}

export const INCENTIVE_DISCLOSURE =
  "You may receive a reward for an honest review, whether it is positive or negative.";

/** Names how many items are shown when the page budget stops before the order ends. */
function truncationDisclosure(
  response: Pick<OrderReviewStatusResponse, "items" | "totalLineItems">,
): string {
  const shown = response.items.length;
  const total = response.totalLineItems;
  return total !== undefined && total > shown
    ? `Showing the first ${shown} of ${total} items in this order.`
    : `Showing the first ${shown} items in this order.`;
}

/** Defense-in-depth client guard so solicitation embedded in a product title never reaches the UI. */
function safeOrderItemTitle(raw: string): string {
  const cleaned = plain(raw);
  return cleaned && !isRatingGatedCopy(cleaned) ? cleaned : "Product";
}

/** Pure projection of the API response. Renders nothing when the fetch failed or is empty. */
export function buildOrderReviewsViewModel(
  response: Pick<
    OrderReviewStatusResponse,
    "ok" | "items" | "incentiveOffered" | "totalLineItems" | "hasMore"
  >,
  options: { readonly heading?: string } = {},
): OrderReviewsViewNode[] {
  if (!response.ok || response.items.length === 0) return [];
  const nodes: OrderReviewsViewNode[] = [
    { type: "heading", text: neutralHeading(options.heading) },
  ];
  for (const item of response.items) {
    const href = item.status === "not_reviewed" ? item.reviewUrl : undefined;
    nodes.push({
      type: "item",
      productId: item.productId,
      title: safeOrderItemTitle(item.title),
      statusLabel: STATUS_LABELS[item.status],
      action: href ? { label: "Write a review", href } : null,
    });
  }
  if (response.incentiveOffered && response.items.some((item) => item.status === "not_reviewed")) {
    nodes.push({ type: "disclosure", text: INCENTIVE_DISCLOSURE });
  }
  if (response.hasMore === true) {
    nodes.push({ type: "disclosure", text: truncationDisclosure(response) });
  }
  return nodes;
}

// The extension host supplies these globals. Keep its runtime independent of the Node API.
interface Signal<T> {
  value: T;
  subscribe(listener: () => void): () => void;
}
interface UiElement {
  append(...children: UiElement[]): void;
  setAttribute(key: string, value: string): void;
  textContent: string;
}
declare const document: {
  body: { replaceChildren(...children: UiElement[]): void };
  createElement(tag: string): UiElement;
};
declare const shopify: {
  settings: Signal<{ api_base_url?: string; heading?: string }>;
  /** `editor` is set only while the block renders in an editor. */
  extension?: { editor?: { type?: string } };
  order: Signal<{ id: string } | undefined>;
  sessionToken: { get(): Promise<string> };
};

function element(tag: string, text: string): UiElement {
  const child = document.createElement(tag);
  child.textContent = text;
  return child;
}

function renderSetupNotice(reason: string): UiElement[] {
  if (!shopify.extension?.editor) return [];
  const { title, body } = apiBaseUrlSetupNotice(reason);
  const banner = document.createElement("s-banner");
  banner.setAttribute("tone", "warning");
  banner.append(element("s-heading", title), element("s-text", body));
  return [banner];
}

function renderNode(node: OrderReviewsViewNode): UiElement {
  if (node.type === "heading") return element("s-heading", node.text);
  if (node.type === "disclosure") return element("s-text", node.text);
  const row = document.createElement("s-stack");
  row.setAttribute("direction", "inline");
  row.append(element("s-text", node.title), element("s-text", node.statusLabel));
  if (node.action) {
    const link = element("s-link", node.action.label);
    link.setAttribute("href", node.action.href);
    link.setAttribute("target", "_blank");
    row.append(link);
  }
  return row;
}

async function getSessionTokenBounded(budgetMs: number): Promise<string | null> {
  if (budgetMs <= 0) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      shopify.sessionToken.get().then((t) => (typeof t === "string" && t.length > 0 ? t : null)),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), budgetMs);
      }),
    ]);
  } catch {
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export default function orderReviewsBlock(options?: {
  readonly budgetMs?: number;
  readonly allowedOrigins?: readonly string[];
}) {
  const budgetMs = Math.min(options?.budgetMs ?? ORDER_REVIEWS_BUDGET_MS, ORDER_REVIEWS_BUDGET_MS);
  let revision = 0;
  async function refresh(current: number) {
    const deadline = Date.now() + budgetMs;
    const { api_base_url: setting, heading } = shopify.settings.value;
    const base = validateApiBaseUrlSetting(setting, options?.allowedOrigins);
    if (!base.ok) {
      document.body.replaceChildren(...renderSetupNotice(base.reason));
      return;
    }
    const orderId = shopify.order.value?.id;
    if (!orderId) {
      document.body.replaceChildren();
      return;
    }
    const sessionToken = await getSessionTokenBounded(deadline - Date.now());
    if (current !== revision) return;
    const remainingMs = deadline - Date.now();
    if (!sessionToken || remainingMs <= 0) {
      document.body.replaceChildren();
      return;
    }
    const response = await fetchCustomerOrderReviewStatus({
      apiBaseUrl: base.baseUrl,
      sessionToken,
      orderId: orderId.replace("gid://shopify/Order/", ""),
      timeoutMs: remainingMs,
      ...(options?.allowedOrigins
        ? { allowedOrigins: options.allowedOrigins }
        : { allowAnyHttpsOrigin: true }),
    });
    if (current !== revision) return;
    document.body.replaceChildren(
      ...buildOrderReviewsViewModel(response, heading ? { heading } : {}).map(renderNode),
    );
  }

  const update = () => {
    const current = ++revision;
    void refresh(current).catch(() => {
      if (current === revision) document.body.replaceChildren();
    });
  };
  shopify.settings.subscribe(update);
  shopify.order.subscribe(update);
  update();
}
