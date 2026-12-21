// Customer Accounts order-status block: lists the order's products with their review status and a
// "Write a review" link. Fail-open within an 800ms budget: any error, timeout or bad response
// renders nothing rather than delaying the order page. No Node APIs; pure helpers are exported
// for unit tests.
//
// FTC 16 CFR 465: the block invites every buyer equally and never shows or branches on a rating,
// so it cannot steer only happy customers toward reviewing.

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
}

export interface FetchOrderReviewStatusOptions {
  readonly apiBaseUrl: string;
  readonly sessionToken: string;
  readonly orderId: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly allowLocalhost?: boolean;
  readonly allowedOrigins?: readonly string[];
}

export const ORDER_REVIEWS_BUDGET_MS = 800;
const MAX_ITEMS = 50;
const EMPTY: OrderReviewStatusResponse = { ok: false, items: [], incentiveOffered: false };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const CANONICAL_API_ORIGIN = "https://api.reviews.archwayai.com";

function apiBaseUrlFor(
  apiBaseUrl: string,
  allowLocalhost: boolean,
  allowedOrigins: readonly string[] | undefined,
): URL | null {
  let url: URL;
  try {
    url = new URL(apiBaseUrl);
  } catch {
    return null;
  }
  const local = allowLocalhost && url.protocol === "http:" && url.hostname === "localhost";
  if ((!local && url.protocol !== "https:") || url.username || url.password) return null;
  if (url.search || url.hash) return null;
  if (!(allowedOrigins ?? (local ? [url.origin] : [CANONICAL_API_ORIGIN])).includes(url.origin)) {
    return null;
  }
  return url;
}

function reviewUrlFor(raw: unknown, apiOrigin: string): string | undefined {
  if (typeof raw !== "string") return undefined;
  try {
    const url = new URL(raw);
    return url.origin === apiOrigin &&
      /^\/v1\/collect\/[^/]+\/?$/.test(url.pathname) &&
      !url.username &&
      !url.password
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
}

function parseItem(raw: unknown, apiOrigin: string): OrderReviewItem | null {
  if (!isRecord(raw)) return null;
  const { productId, title, status } = raw;
  if (typeof productId !== "string" || !productId || typeof title !== "string") return null;
  if (status !== "not_reviewed" && status !== "submitted" && status !== "published") return null;
  const reviewUrl = status === "not_reviewed" ? reviewUrlFor(raw.reviewUrl, apiOrigin) : undefined;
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
}: FetchOrderReviewStatusOptions): Promise<OrderReviewStatusResponse> {
  try {
    const url = apiBaseUrlFor(apiBaseUrl, allowLocalhost, allowedOrigins);
    if (!url || !sessionToken || !orderId || timeoutMs <= 0) return EMPTY;
    const apiOrigin = url.origin;
    url.pathname =
      url.pathname.replace(/\/+$/, "") +
      `/v1/customer-account/orders/${encodeURIComponent(orderId)}/reviews`;
    const signal = AbortSignal.timeout(Math.min(timeoutMs, ORDER_REVIEWS_BUDGET_MS));
    const expired = new Promise<OrderReviewStatusResponse>((resolve) => {
      signal.addEventListener("abort", () => resolve(EMPTY), { once: true });
    });
    const request = fetchImpl(url.href, {
      method: "GET",
      headers: { authorization: `Bearer ${sessionToken}`, accept: "application/json" },
      redirect: "error",
      signal,
    }).then(async (response): Promise<OrderReviewStatusResponse> => {
      if (!response.ok) return EMPTY;
      const data: unknown = await response.json();
      if (!isRecord(data) || !Array.isArray(data.items)) return EMPTY;
      const items = data.items
        .slice(0, MAX_ITEMS)
        .map((item) => parseItem(item, apiOrigin))
        .filter((item): item is OrderReviewItem => item !== null);
      return { ok: true, items, incentiveOffered: data.incentiveOffered === true };
    });
    return await Promise.race([request, expired]);
  } catch {
    return EMPTY;
  }
}

function plain(text: string): string {
  return text
    .replace(/<[^>]*>/g, "")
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

export const INCENTIVE_DISCLOSURE =
  "You may receive a reward for an honest review, whether it is positive or negative.";

/** Pure projection of the API response. Renders nothing when the fetch failed or is empty. */
export function buildOrderReviewsViewModel(
  response: Pick<OrderReviewStatusResponse, "ok" | "items" | "incentiveOffered">,
  options: { readonly heading?: string } = {},
): OrderReviewsViewNode[] {
  if (!response.ok || response.items.length === 0) return [];
  const nodes: OrderReviewsViewNode[] = [
    { type: "heading", text: plain(options.heading ?? "") || "Review your order" },
  ];
  for (const item of response.items) {
    const href = item.status === "not_reviewed" ? item.reviewUrl : undefined;
    nodes.push({
      type: "item",
      productId: item.productId,
      title: plain(item.title) || "Product",
      statusLabel: STATUS_LABELS[item.status],
      action: href ? { label: "Write a review", href } : null,
    });
  }
  if (response.incentiveOffered && response.items.some((item) => item.status === "not_reviewed")) {
    nodes.push({ type: "disclosure", text: INCENTIVE_DISCLOSURE });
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
  order: Signal<{ id: string } | undefined>;
  sessionToken: { get(): Promise<string> };
};

function element(tag: string, text: string): UiElement {
  const child = document.createElement(tag);
  child.textContent = text;
  return child;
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
    const { api_base_url: apiBaseUrl, heading } = shopify.settings.value;
    const orderId = shopify.order.value?.id;
    if (!apiBaseUrl || !orderId) {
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
      apiBaseUrl,
      sessionToken,
      orderId: orderId.replace("gid://shopify/Order/", ""),
      timeoutMs: remainingMs,
      ...(options?.allowedOrigins ? { allowedOrigins: options.allowedOrigins } : {}),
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
