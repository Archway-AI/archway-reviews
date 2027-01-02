import {
  apiBaseUrlSetupNotice,
  validateApiBaseUrlSetting,
  validateExtensionBaseUrl,
} from "./api-base-url.ts";
import { checkoutDecimals } from "./checkout-currency.ts";
import type { CheckoutBlockRenderRequest, RenderedCheckoutBlock } from "./render-contract.ts";

type RenderOptions = CheckoutBlockRenderRequest & {
  apiBaseUrl: string;
  sessionToken: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  allowLocalhost?: boolean;
  allowedOrigins?: readonly string[];
  /** Accept any public HTTPS origin when `allowedOrigins` is unset. The block entry sets it. */
  allowAnyHttpsOrigin?: boolean;
};

interface RenderResponse {
  ok: boolean;
  blocks: readonly RenderedCheckoutBlock[];
  cartAttributes: { checkout_experiments?: string };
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
  allowAnyHttpsOrigin = false,
}: RenderOptions): Promise<RenderResponse> {
  const empty: RenderResponse = { ok: false, blocks: [], cartAttributes: {} };
  try {
    const base = validateExtensionBaseUrl(apiBaseUrl, {
      allowLocalhost,
      allowedOrigins,
      allowAnyHttpsOrigin,
    });
    if (!base.ok || !sessionToken || timeoutMs <= 0) return empty;
    const url = new URL(base.baseUrl);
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
  | {
      type: "trust_grid";
      heading: string;
      columns: 1 | 2;
      items: { title: string; subtitle: string; trailingCheck?: boolean }[];
    }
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
      incentiveDisclosure?: string;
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
          heading: plain(block.heading ?? ""),
          items: block.items.map(({ icon, title, subtitle }) => {
            const checked = icon === "shield-check";
            const trailingCheck =
              checked &&
              block.slot === "thank_you_after_details" &&
              block.columns === 1 &&
              block.items.length === 1;
            return {
              title: (checked && !trailingCheck ? "✓ " : "") + plain(title),
              subtitle: plain(subtitle),
              ...(trailingCheck ? { trailingCheck } : {}),
            };
          }),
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
          ...(block.incentiveDisclosure
            ? { incentiveDisclosure: plain(block.incentiveDisclosure) }
            : {}),
          insiderLabel: plain(block.insiderLabel ?? ""),
        });
        break;
      case "control_holdout":
        return [];
    }
  }
  return nodes;
}

type BlockSlot = CheckoutBlockRenderRequest["slot"];

/**
 * The three Shopify extension surfaces this one extension registers for, and the slots each one
 * may request from the render endpoint. A target with several slots lets the merchant choose
 * (the `slot` setting); a target with one slot always requests it.
 */
export const SLOTS_BY_TARGET = {
  "purchase.checkout.block.render": [
    "before_express_checkout",
    "after_order_summary",
    "before_pay_button",
  ],
  "purchase.thank-you.block.render": ["thank_you_after_details"],
  "customer-account.order-status.block.render": ["order_status_after_details"],
} as const satisfies Record<string, readonly BlockSlot[]>;

export type CheckoutExtensionTarget = keyof typeof SLOTS_BY_TARGET;

/** The slot a target renders: the merchant's choice if that target offers it, else its first. */
export function slotForTarget(target: CheckoutExtensionTarget, chosen?: unknown): BlockSlot {
  const slots: readonly BlockSlot[] = SLOTS_BY_TARGET[target];
  return slots.find((slot) => slot === chosen) ?? slots[0]!;
}

// The extension host supplies these globals. Keep its runtime independent of the Node API.
// Thank-you and order-status pages expose only part of the checkout API, so every member that
// is not on all three surfaces is optional and read defensively.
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
  settings: Signal<{ api_base_url?: string; slot?: string }>;
  /** `editor` is set only while the block renders in the checkout editor. */
  extension?: { editor?: { type?: string } };
  checkoutToken?: Signal<string | undefined>;
  orderConfirmation?: Signal<{ order?: { id?: string } } | undefined>;
  order?: Signal<{ id?: string } | undefined>;
  sessionToken: { get(): Promise<string> };
  lines?: Signal<
    readonly {
      quantity: number;
      merchandise?: { id?: string; product?: { id?: string } };
    }[]
  >;
  cost?: { subtotalAmount?: Signal<{ amount: number; currencyCode: string } | undefined> };
  localization?: { currency?: Signal<{ isoCode?: string } | undefined> };
  attributes?: Signal<readonly { key: string; value: string }[]>;
  instructions?: Signal<{ attributes?: { canUpdateAttributes?: boolean } }>;
  applyAttributeChange?(change: {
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

function renderSetupNotice(reason: string): CheckoutElement[] {
  if (!shopify.extension?.editor) return [];
  const { title, body } = apiBaseUrlSetupNotice(reason);
  const banner = document.createElement("s-banner");
  banner.setAttribute("tone", "warning");
  banner.append(element("s-heading", title), element("s-text", body));
  return [banner];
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
      if (item.trailingCheck) {
        grid.setAttribute("gridTemplateColumns", "1fr auto");
        grid.append(cell, element("s-text", "✓"));
      } else grid.append(cell);
    }
    if (!node.heading) return grid;
    const stack = document.createElement("s-stack");
    stack.append(element("s-heading", node.heading), grid);
    return stack;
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
  const line = document.createElement("s-grid");
  line.setAttribute("gridTemplateColumns", "1fr auto");
  line.append(
    element(
      "s-text",
      `“${node.quote}” ${node.authorName}${node.verifiedBuyer ? " · Verified buyer" : ""}`,
    ),
    element("s-text", node.stars),
  );
  card.append(line);
  if (node.incentiveDisclosed) {
    card.append(element("s-text", node.incentiveDisclosure || "Incentivized review"));
  }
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
  // Thank-you and order-status pages cannot write cart attributes: skip quietly there.
  const apply = shopify.applyAttributeChange;
  if (!apply || !shopify.instructions?.value?.attributes?.canUpdateAttributes) return;
  const parsed = parseObjectOrEmpty(assignment);
  for (const [experimentId, variantKey] of Object.entries(parsed)) {
    if (!experimentId || typeof variantKey !== "string" || !variantKey) continue;
    // Write one attribute per experiment so concurrent checkout blocks never overwrite each other.
    const key = EXPERIMENT_ATTR_PREFIX + experimentId;
    const previous = shopify.attributes?.value?.find((attr) => attr.key === key)?.value;
    if (variantKey !== previous) {
      await apply.call(shopify, { type: "updateAttribute", key, value: variantKey });
    }
  }
}

const GID_PREFIX = /^gid:\/\/shopify\/[A-Za-z]+\//;

/** The id the server keys exposure on: the checkout token, else the order id on post-purchase pages. */
function cartTokenFor(target: CheckoutExtensionTarget): string | undefined {
  const checkoutToken = shopify.checkoutToken?.value;
  if (checkoutToken) return checkoutToken;
  if (target === "purchase.checkout.block.render") return undefined;
  const orderId =
    target === "purchase.thank-you.block.render"
      ? shopify.orderConfirmation?.value?.order?.id
      : shopify.order?.value?.id;
  return orderId ? orderId.replace(GID_PREFIX, "") : undefined;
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
  readonly target?: CheckoutExtensionTarget;
  readonly budgetMs?: number;
  readonly allowedOrigins?: readonly string[];
}) {
  const target = options?.target ?? "purchase.checkout.block.render";
  const budgetMs = Math.min(options?.budgetMs ?? CHECKOUT_BUDGET_MS, CHECKOUT_BUDGET_MS);
  let revision = 0;
  async function refresh(current: number) {
    const deadline = Date.now() + budgetMs;
    const { api_base_url: setting, slot: chosen } = shopify.settings.value;
    const base = validateApiBaseUrlSetting(setting, options?.allowedOrigins);
    if (!base.ok) {
      document.body.replaceChildren(...renderSetupNotice(base.reason));
      return;
    }
    const slot = slotForTarget(target, chosen);
    const cartToken = cartTokenFor(target);
    if (!cartToken) {
      document.body.replaceChildren();
      return;
    }
    const subtotalAmount = shopify.cost?.subtotalAmount?.value;
    const amount = subtotalAmount?.amount ?? 0;
    const currencyCode =
      subtotalAmount?.currencyCode ?? shopify.localization?.currency?.value?.isoCode ?? "USD";
    const sessionToken = await getSessionTokenBounded(deadline - Date.now());
    if (current !== revision) return;
    const remainingMs = deadline - Date.now();
    if (!sessionToken || remainingMs <= 0) {
      document.body.replaceChildren();
      return;
    }
    const response = await fetchShopifyCheckoutBlocks({
      apiBaseUrl: base.baseUrl,
      slot,
      cartToken,
      currencyCode,
      subtotal: Math.round(amount * 10 ** checkoutDecimals(currencyCode)),
      cartLines: (shopify.lines?.value ?? []).flatMap(({ merchandise, quantity }) => {
        // Custom or deleted line items have no product: skip them rather than blank the block.
        const productId = merchandise?.product?.id;
        if (typeof productId !== "string" || !productId) return [];
        return [
          {
            // Match the numeric IDs used by Liquid and orders/create.
            productId: productId.replace("gid://shopify/Product/", ""),
            variantId: (merchandise?.id ?? "").replace("gid://shopify/ProductVariant/", ""),
            quantity,
          },
        ];
      }),
      sessionToken,
      timeoutMs: remainingMs,
      ...(options?.allowedOrigins
        ? { allowedOrigins: options.allowedOrigins }
        : { allowAnyHttpsOrigin: true }),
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
  for (const watched of [
    shopify.settings,
    shopify.checkoutToken,
    shopify.orderConfirmation,
    shopify.order,
    shopify.lines,
  ]) {
    try {
      watched?.subscribe(update);
    } catch {
      // A surface that cannot be watched still renders once.
    }
  }
  update();
}
