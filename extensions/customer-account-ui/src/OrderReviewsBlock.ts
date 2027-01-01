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
const SOLICITING_TITLE_PATTERNS: readonly RegExp[] = [
  /(?<!\b(?:0|1|zero|one)\s*(?:[-–—]|to)\s*)\b(?:[45]|four|five)(?:\s*(?:[-–—]|or|to)\s*(?:5|five))?\s*\+?\s*[-–—]?\s*stars?\b/i,
  /\b(?:rates?|scores?|gives?|leaves?|posts?|submits?)\s+(?:us\s+|it\s+|this\s+)?(?:a\s+)?(?:[45]|four|five)\b/i,
  /\b(?:no\s+(?:coupons?|rewards?|discounts?|vouchers?|gifts?|gift\s*cards?|credits?|free\s+shipping|(?:loyalty\s+|bonus\s+|reward\s+)?points?)|not\s+eligible|(?:will\s+not|would\s+not|cannot)\s+(?:get|earn|receive|qualify))[^.!?]{0,45}\b(?:negative|bad|poor|low|critical|[123][- ]?stars?)\b/i,
  /\b(?:if|when)\s+(?:your\s+|the\s+)?(?:reviews?|ratings?|scores?|feedback)\s+(?:is|are)\s+(?:negative|bad|poor|low|critical|[123][- ]?stars?)\s*(?:,\s*(?:then\s+)?|then\s+)?(?:(?:you|buyers?|customers?|we)\s+)?(?:(?:will|would|can|may)\s+)?(?:no\b|will\s+not|would\s+not|cannot|get\s+no|receive\s+no|earn\s+no|forfeit|lose|not\s+eligible|ineligible|disqualified)/i,
  /\bno\s+(?:negative|bad|poor|low|critical|[123][- ]?stars?)\s+(?:reviews?|ratings?|scores?|feedback)\b/i,
  /\b(?:negative|bad|poor|low|critical|[123][- ]?stars?)\s+(?:reviews?|ratings?|scores?|feedback)\s+(?:(?:(?:should|must|will|can|may)\s+(?:stay|remain|be\s+kept)\s+(?:private(?:ly)?|offline))|(?:by|via|through|to|with)\s+(?:email|e-mail|support|dm|private\s+message)\s+only|only\s+(?:by|via|through|to|with)\s+(?:email|e-mail|support|dm|private\s+message)|private(?:ly)?\s+only)/i,
  /\b(?:keep|send|email|direct|route|share)\s+(?:any\s+|all\s+|your\s+)?(?:negative|bad|poor|low|critical|[123][- ]?stars?)\s+(?:reviews?|ratings?|scores?|feedback)\s+(?:private(?:ly)?|offline|(?:by|via|to|with)\s+(?:email|e-mail|support)\s*(?:only|instead)?)/i,
  /\b(?:do\s+not|never|avoid|refrain\s+from)\s+(?:leave|leaving|write|writing|post|posting|submit|submitting|give|giving|rate|rating)\s+(?:us\s+)?(?:a\s+|an\s+|any\s+)?(?:negative|bad|poor|low|critical|[123][- ]?stars?|one\s+star)\b/i,
  /\b(?:only\s+(?:a\s+)?(?:[45]'?s?|five)|(?:a\s+)?[45]'?s?)\s+(?:(?:is|are|will|can|would|should|may|might|must|gets?)\s+(?:(?:[a-z]{2,20}ly|very|so|quite|always|only|still)\s+){0,2}(?:be\s+(?:(?:[a-z]{2,20}ly|very|so|quite|always|only|still)\s+){0,2})?)?(?:eligible|qualified|rewarded|awarded|given|granted|paid|required|earns?|earn|wins?|win|gets?|get|receives?|receive|unlocks?|unlock|means?|doubles?|triples?|worth)\b/i,
  /\b(?:(?:only|[a-z]{2,20}ly)\s+)?(?:reward|rewards|pay|pays|credit|credits|incentivi[sz]e[sd]?)\s+(?:(?:only|all|every|a|the)\s+){0,2}(?:[45]'?s|fives|fours|(?:perfect\s+)?[45]|five)\b/i,
  /\b(?:(?:only|[a-z]{2,20}ly)\s+)?(?:give|gives|award|awards|grant|grants|send|sends|issue|issues|offer|offers)\s+(?:only\s+)?(?:(?:a|an|any|extra|bonus|double|free|loyalty)\s+){0,2}(?:coupons?|discounts?|vouchers?|gifts?|gift\s*cards?|rewards?|points?|credits?|free\s+shipping)\s+(?:only\s+)?(?:to|for)\s+(?:(?:only|all|every|a|the)\s+){0,2}(?:[45]'?s|fives|fours|[45]|five|positive\s+reviews?)\b/i,
  /\b(?:(?:only|[a-z]{2,20}ly)\s+)?(?:give|gives|award|awards|grant|grants|send|sends|issue|issues|offer|offers)\s+(?:(?:only|all|every|a|the)\s+){0,2}(?:[45]'?s|fives|fours|positive\s+reviews?)\s+(?:(?:a|an|any|extra|bonus|double|free|loyalty)\s+){0,2}(?:coupons?|discounts?|vouchers?|gifts?|gift\s*cards?|rewards?|points?|credits?|free\s+shipping)\b/i,
  /\b(?:for|in\s+exchange\s+for|in\s+return\s+for|if\s+you\s+(?:leave|give|write|post|submit|share|send)(?:\s+us)?)\s+(?:a\s+|an\s+|your\s+)?(?:praise|endorsements?|compliments?|recommendations?|testimonials?|shout[- ]?outs?|kudos)\b/i,
  /\b(?:positive|good|great|glowing|favou?rable|high[- ]?star|outstanding|excellent|perfect)\s+(?:\w+\s+)?(?:reviews?|ratings?|scores?|feedback|endorsements?|compliments?|recommendations?)\b(?![\s,]+or\s+(?:negative|bad|poor|low))/i,
];

function safeOrderItemTitle(raw: string): string {
  const cleaned = plain(raw);
  if (!cleaned) return "Product";
  const folded = cleaned
    .replace(/\p{Cf}/gu, "")
    .normalize("NFKC")
    .replace(/[\u2018\u2019\u02bc\u02b9]/g, "'")
    .replace(/[\u2010\u2011\u2012\u2212]/g, "-");
  const expanded = folded
    .replace(/\b(i|you|we|they|it|she|he|that|there|who)'ll\b/gi, "$1 will")
    .replace(/\b(i|you|we|they|it|she|he|that|there|who)'d\b/gi, "$1 would")
    .replace(/\b(you|we|they)'re\b/gi, "$1 are")
    .replace(/\bwon't\b/gi, "will not")
    .replace(/\bcan't\b/gi, "cannot")
    .replace(/\b(do|does|did|would|could|should|is|are|was|were)n't\b/gi, "$1 not");
  return SOLICITING_TITLE_PATTERNS.some((pattern) => pattern.test(expanded)) ? "Product" : cleaned;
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
