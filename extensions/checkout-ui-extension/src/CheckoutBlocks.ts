import type {
  CheckoutBlockRenderRequest,
  RenderedCheckoutBlock,
} from "../../../src/domain/checkout-cro.ts";

type RenderOptions = CheckoutBlockRenderRequest & {
  apiBaseUrl: string;
  sessionToken: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  allowLocalhost?: boolean;
  allowedOrigins?: readonly string[];
};

interface RenderResponse {
  ok: boolean;
  blocks: readonly RenderedCheckoutBlock[];
  cartAttributes: { checkout_experiments?: string };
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

export async function fetchShopifyCheckoutBlocks({
  apiBaseUrl,
  sessionToken,
  slot,
  cartToken,
  cartLines,
  subtotal,
  currencyCode,
  timeoutMs = 800,
  fetchImpl = fetch,
  allowLocalhost = false,
  allowedOrigins,
}: RenderOptions): Promise<RenderResponse> {
  const empty: RenderResponse = { ok: false, blocks: [], cartAttributes: {} };
  try {
    const url = apiBaseUrlFor(apiBaseUrl, allowLocalhost, allowedOrigins);
    if (!url || !sessionToken || timeoutMs <= 0) return empty;
    url.pathname = url.pathname.replace(/\/+$/, "") + "/v1/checkout-blocks/shopify-render";
    const signal = AbortSignal.timeout(Math.min(timeoutMs, 800));
    // Bound the entire response, including readers that ignore cancellation.
    const expired = new Promise<RenderResponse>((resolve) => {
      signal.addEventListener("abort", () => resolve(empty), { once: true });
    });
    const request = fetchImpl(url.href, {
      method: "POST",
      headers: { authorization: `Bearer ${sessionToken}`, "content-type": "application/json" },
      body: JSON.stringify({ slot, cartToken, cartLines, subtotal, currencyCode }),
      redirect: "error",
      signal,
    }).then(async (response) => {
      if (!response.ok) return empty;
      const data = (await response.json()) as RenderResponse;
      if (!Array.isArray(data.blocks)) return empty;
      const assignment = data.cartAttributes?.checkout_experiments;
      return {
        ok: true,
        blocks: data.blocks,
        cartAttributes: typeof assignment === "string" ? { checkout_experiments: assignment } : {},
      };
    });
    return await Promise.race([request, expired]);
  } catch {
    return empty;
  }
}

function plain(text: string): string {
  return text
    .replace(/<[^>]*>/g, "")
    .replace(/\p{Cc}/gu, " ")
    .trim();
}

function stars(score: number): string {
  const filled = Math.min(5, Math.max(0, Math.round(score)));
  return "★".repeat(filled) + "☆".repeat(5 - filled);
}

type ViewNode =
  | { type: "rating_banner"; stars: string; score: string; label: string }
  | { type: "trust_grid"; columns: 1 | 2; items: { title: string; subtitle: string }[] }
  | {
      type: "callout_banner";
      tone: "info" | "success" | "warning" | "neutral";
      title: string;
      body: string;
    }
  | {
      type: "quote_card";
      heading: string;
      stars: string;
      quote: string;
      authorName: string;
      verifiedBuyer: boolean;
      incentiveDisclosed: boolean;
      insiderLabel: string;
    };

// Only project visible content. Assignment metadata remains on the response for every arm.
export function buildShopifyCheckoutViewModel(
  response: Pick<RenderResponse, "blocks">,
): ViewNode[] {
  const nodes: ViewNode[] = [];
  for (const block of response.blocks) {
    const { type } = block;
    switch (type) {
      case "rating_banner":
        nodes.push({
          type,
          stars: stars(Number(block.score)),
          score: plain(block.score),
          label: plain(block.label),
        });
        break;
      case "trust_grid":
        nodes.push({
          type,
          columns: block.columns,
          items: block.items.map(({ title, subtitle }) => ({
            title: plain(title),
            subtitle: plain(subtitle),
          })),
        });
        break;
      case "callout_banner":
        nodes.push({
          type,
          tone: block.tone,
          title: plain(block.title),
          body: plain(block.body),
        });
        break;
      case "quote_card":
        nodes.push({
          type,
          heading: plain(block.heading ?? ""),
          stars: stars(block.rating),
          quote: plain(block.quote),
          authorName: plain(block.authorName),
          verifiedBuyer: block.verifiedBuyer === true,
          incentiveDisclosed: block.incentiveDisclosed,
          insiderLabel: plain(block.insiderLabel ?? ""),
        });
        break;
      case "control_holdout":
        return [];
    }
  }
  return nodes;
}

// The extension host supplies these globals. Keep its runtime independent of the Node API.
interface Signal<T> {
  value: T;
  subscribe(listener: () => void): () => void;
}
interface CheckoutElement {
  append(...children: CheckoutElement[]): void;
  setAttribute(key: string, value: string): void;
  textContent: string;
}
declare const document: {
  body: { replaceChildren(...children: CheckoutElement[]): void };
  createElement(tag: string): CheckoutElement;
};
declare const shopify: {
  settings: Signal<{ api_base_url?: string; slot?: CheckoutBlockRenderRequest["slot"] }>;
  checkoutToken: Signal<string | undefined>;
  sessionToken: { get(): Promise<string> };
  lines: Signal<
    readonly { quantity: number; merchandise: { id: string; product: { id: string } } }[]
  >;
  cost: { subtotalAmount: Signal<{ amount: number; currencyCode: string }> };
  attributes: Signal<readonly { key: string; value: string }[]>;
  instructions: Signal<{ attributes: { canUpdateAttributes: boolean } }>;
  applyAttributeChange(change: {
    type: "updateAttribute";
    key: string;
    value: string;
  }): Promise<unknown>;
};

function element(tag: string, text: string): CheckoutElement {
  const child = document.createElement(tag);
  child.textContent = text;
  return child;
}

function renderNode(node: ViewNode): CheckoutElement {
  if (node.type === "rating_banner") {
    return element("s-text", `${node.stars} ${node.score} ${node.label}`);
  }
  if (node.type === "trust_grid") {
    const grid = document.createElement("s-grid");
    grid.setAttribute("gridTemplateColumns", node.columns === 2 ? "1fr 1fr" : "1fr");
    for (const item of node.items) {
      const cell = document.createElement("s-stack");
      cell.append(element("s-text", item.title), element("s-text", item.subtitle));
      grid.append(cell);
    }
    return grid;
  }
  if (node.type === "callout_banner") {
    const banner = document.createElement("s-banner");
    banner.setAttribute("tone", node.tone === "neutral" ? "auto" : node.tone);
    if (node.title) banner.append(element("s-heading", node.title));
    if (node.body) banner.append(element("s-text", node.body));
    return banner;
  }
  const card = document.createElement("s-stack");
  if (node.heading) card.append(element("s-heading", node.heading));
  card.append(
    element("s-text", `${node.stars} “${node.quote}”`),
    element("s-text", node.authorName),
  );
  if (node.verifiedBuyer) card.append(element("s-badge", "Verified buyer"));
  if (node.incentiveDisclosed) card.append(element("s-text", "Incentivized review"));
  if (node.insiderLabel) card.append(element("s-text", node.insiderLabel));
  return card;
}

function parseObjectOrEmpty(raw: string | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

const CHECKOUT_BUDGET_MS = 800;
const EXPERIMENT_ATTR_PREFIX = "archway_exp_";

async function applyAssignment(assignment: string) {
  if (!shopify.instructions.value.attributes.canUpdateAttributes) return;
  const parsed = parseObjectOrEmpty(assignment);
  for (const [experimentId, variantKey] of Object.entries(parsed)) {
    if (!experimentId || typeof variantKey !== "string" || !variantKey) continue;
    // Write one attribute per experiment so concurrent checkout blocks never overwrite each other.
    const key = EXPERIMENT_ATTR_PREFIX + experimentId;
    const previous = shopify.attributes.value.find((attr) => attr.key === key)?.value;
    if (variantKey !== previous) {
      await shopify.applyAttributeChange({ type: "updateAttribute", key, value: variantKey });
    }
  }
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

export default function checkoutBlocks(options?: {
  readonly budgetMs?: number;
  readonly allowedOrigins?: readonly string[];
}) {
  const budgetMs = Math.min(options?.budgetMs ?? CHECKOUT_BUDGET_MS, CHECKOUT_BUDGET_MS);
  let revision = 0;
  async function refresh(current: number) {
    const deadline = Date.now() + budgetMs;
    const { api_base_url: apiBaseUrl, slot = "before_express_checkout" } = shopify.settings.value;
    const cartToken = shopify.checkoutToken.value;
    if (!apiBaseUrl || !cartToken) {
      document.body.replaceChildren();
      return;
    }
    const { amount, currencyCode } = shopify.cost.subtotalAmount.value;
    const sessionToken = await getSessionTokenBounded(deadline - Date.now());
    if (current !== revision) return;
    const remainingMs = deadline - Date.now();
    if (!sessionToken || remainingMs <= 0) {
      document.body.replaceChildren();
      return;
    }
    const response = await fetchShopifyCheckoutBlocks({
      apiBaseUrl,
      slot,
      cartToken,
      currencyCode,
      subtotal: Math.round(amount * 100),
      cartLines: shopify.lines.value.map(({ merchandise, quantity }) => ({
        // Match the numeric IDs used by Liquid and orders/create.
        productId: merchandise.product.id.replace("gid://shopify/Product/", ""),
        variantId: merchandise.id.replace("gid://shopify/ProductVariant/", ""),
        quantity,
      })),
      sessionToken,
      timeoutMs: remainingMs,
      ...(options?.allowedOrigins ? { allowedOrigins: options.allowedOrigins } : {}),
    });
    if (current !== revision) return;
    document.body.replaceChildren(...buildShopifyCheckoutViewModel(response).map(renderNode));
    const assignment = response.cartAttributes.checkout_experiments;
    if (assignment) await applyAssignment(assignment).catch(() => {});
  }

  const update = () => {
    const current = ++revision;
    void refresh(current).catch(() => {
      if (current === revision) document.body.replaceChildren();
    });
  };
  shopify.settings.subscribe(update);
  shopify.checkoutToken.subscribe(update);
  shopify.lines.subscribe(update);
  update();
}
