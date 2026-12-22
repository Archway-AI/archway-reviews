import { safeGetItem, safeLocalStorage, safeSetItem } from "./auth.ts";
import { isShopifyShopDomain } from "./session.ts";
import type { AdminSetupStatus } from "../client.ts";

export const SETUP_STEP_IDS = [
  "connect",
  "app_embed",
  "theme_blocks",
  "metafields",
  "requests",
  "first_decision",
] as const;
export type SetupStepId = (typeof SETUP_STEP_IDS)[number];

/** Theme steps cannot be read from the API, so the merchant confirms them in the checklist. */
export const MANUAL_SETUP_STEPS = [
  "app_embed",
  "theme_blocks",
] as const satisfies readonly SetupStepId[];
export type ManualSetupStep = (typeof MANUAL_SETUP_STEPS)[number];

/** Steps that only exist on Shopify: theme blocks and product metafields have no commerce-host equivalent. */
export const SHOPIFY_ONLY_SETUP_STEPS: readonly SetupStepId[] = ["theme_blocks", "metafields"];

export interface SetupLink {
  readonly label: string;
  readonly href: string;
}

export interface SetupStep {
  readonly id: SetupStepId;
  readonly title: string;
  readonly description: string;
  readonly done: boolean;
  readonly manual: boolean;
  readonly links: readonly SetupLink[];
  /** In-app route to finish the step, when there is one. */
  readonly route?: {
    readonly route: "settings" | "widgets" | "collect" | "reviews";
    readonly tab?: string;
  };
}

export interface SetupProgress {
  readonly steps: readonly SetupStep[];
  readonly completed: number;
  readonly total: number;
  readonly complete: boolean;
}

/**
 * Shopify theme editor deep links. With the app's client id they activate the app embed or add the
 * block directly; without it they open the theme editor.
 */
export function themeEditorLinks(
  shopDomain: string | null,
  extensions: AdminSetupStatus["shopifyExtensions"],
  apiKey: string | null,
): {
  readonly appEmbed: string | null;
  readonly starRating: string | null;
  readonly reviews: string | null;
} {
  if (!isShopifyShopDomain(shopDomain)) return { appEmbed: null, starRating: null, reviews: null };
  const editor = `https://${shopDomain}/admin/themes/current/editor`;
  if (!apiKey) return { appEmbed: editor, starRating: editor, reviews: editor };
  const id = encodeURIComponent(apiKey);
  return {
    appEmbed: `${editor}?context=apps&activateAppId=${id}/${extensions.appEmbed}`,
    starRating: `${editor}?template=product&addAppBlockId=${id}/${extensions.starRatingBlock}&target=mainSection`,
    reviews: `${editor}?template=product&addAppBlockId=${id}/${extensions.productReviewsBlock}&target=mainSection`,
  };
}

/**
 * The address that installs the app on this store, or null when this deployment or this store lacks
 * a part of it. Only the address on file is used: installing any other one would make a new store.
 * The install route takes *.myshopify.com addresses only, on both hosts.
 */
function installLink(
  host: AdminSetupStatus["host"],
  publicApiUrl: string | null,
): SetupLink | null {
  if (host.connected || !publicApiUrl || !isShopifyShopDomain(host.shopDomain)) return null;
  const api = publicApiUrl.replace(/\/+$/, "");
  return {
    label: host.kind === "shopify" ? "Install on Shopify" : "Install on Archway Commerce",
    href: `${api}/v1/auth/${host.kind}/install?shop=${encodeURIComponent(host.shopDomain)}`,
  };
}

export function setupProgress(
  status: AdminSetupStatus,
  confirmed: ReadonlySet<ManualSetupStep>,
  apiKey: string | null,
  publicApiUrl: string | null,
): SetupProgress {
  const links = themeEditorLinks(status.host.shopDomain, status.shopifyExtensions, apiKey);
  const shopify = status.host.kind === "shopify";
  const install = installLink(status.host, publicApiUrl);
  const steps: readonly SetupStep[] = [
    {
      id: "connect",
      title: "Connect your store",
      description: status.host.connected
        ? `Connected to ${status.host.shopDomain ?? "your store"}.`
        : install
          ? "Install the app on your store so orders and products can sync."
          : "Ask the person who set up Reviews for your organization for the install link. Orders and products sync after the app is installed.",
      done: status.host.connected,
      manual: false,
      links: install ? [install] : [],
      route: { route: "settings", tab: "setup" },
    },
    {
      id: "app_embed",
      title: shopify ? "Turn on the Reviews app embed" : "Add the storefront widget embed",
      description: "Loads review widgets and structured data on storefront pages.",
      done: confirmed.has("app_embed"),
      manual: true,
      links:
        shopify && links.appEmbed ? [{ label: "Open theme editor", href: links.appEmbed }] : [],
      route: { route: "widgets", tab: "install" },
    },
    {
      id: "theme_blocks",
      title: "Add star rating and reviews blocks",
      description: "Place the rating badge and reviews list on product pages.",
      done: confirmed.has("theme_blocks"),
      manual: true,
      links: [
        ...(shopify && links.starRating
          ? [{ label: "Add star rating", href: links.starRating }]
          : []),
        ...(shopify && links.reviews
          ? [{ label: "Add reviews section", href: links.reviews }]
          : []),
      ],
      route: { route: "widgets", tab: "install" },
    },
    {
      id: "metafields",
      title: "Sync ratings to product metafields",
      description: status.metafieldSync.enabled
        ? `${status.metafieldSync.syncedProducts} products synced so far.`
        : "Turn on metafield sync so themes and search show your ratings.",
      done: status.metafieldSync.enabled && status.metafieldSync.syncedProducts > 0,
      manual: false,
      links: [],
      route: { route: "widgets", tab: "display" },
    },
    {
      id: "requests",
      title: "Schedule review requests",
      description:
        status.requests.enabled && status.requests.senderConfigured
          ? `Requests send ${status.requests.delayDays} days after ${status.requests.delayBasis}.`
          : "Turn on post-delivery requests and choose an active email sender.",
      done: status.requests.enabled && status.requests.senderConfigured,
      manual: false,
      links: [],
      route: { route: "collect", tab: "requests" },
    },
    {
      id: "first_decision",
      title: "Moderate your first review",
      description: "Publish or reject a review in the queue.",
      done: status.counts.decidedReviews > 0,
      manual: false,
      links: [],
      route: { route: "reviews", tab: "queue" },
    },
  ];
  const applicable = shopify
    ? steps
    : steps.filter((step) => !SHOPIFY_ONLY_SETUP_STEPS.includes(step.id));
  const completed = applicable.filter((step) => step.done).length;
  return {
    steps: applicable,
    completed,
    total: applicable.length,
    complete: completed === applicable.length,
  };
}

const MANUAL_STEPS_KEY = "archway-reviews:setup-confirmed";

function readAll(): Record<string, unknown> {
  try {
    const raw: unknown = JSON.parse(safeGetItem(safeLocalStorage(), MANUAL_STEPS_KEY) ?? "{}");
    return typeof raw === "object" && raw !== null && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/**
 * Manual confirmations are keyed by the authenticated tenant id in live mode and by "sample" in
 * sample mode. Never pass a store domain: it can be empty and is not the authenticated identity.
 */
export function readConfirmedSteps(key: string): ReadonlySet<ManualSetupStep> {
  const list = readAll()[key];
  return new Set(
    Array.isArray(list)
      ? list.filter((id): id is ManualSetupStep =>
          (MANUAL_SETUP_STEPS as readonly unknown[]).includes(id),
        )
      : [],
  );
}

export function writeConfirmedSteps(key: string, steps: ReadonlySet<ManualSetupStep>): void {
  // Storage can be unavailable in a sandboxed embedded frame; the checklist then stays in memory.
  safeSetItem(
    safeLocalStorage(),
    MANUAL_STEPS_KEY,
    JSON.stringify({ ...readAll(), [key]: [...steps] }),
  );
}

export interface ConfirmationState {
  readonly key: string | null;
  readonly steps: ReadonlySet<ManualSetupStep>;
}

const NO_CONFIRMATIONS: ReadonlySet<ManualSetupStep> = new Set();

/** Confirmations for `key`: re-read when the key changed, empty while the key is unknown. */
export function syncConfirmations(prev: ConfirmationState, key: string | null): ConfirmationState {
  if (prev.key === key) return prev;
  return { key, steps: key ? readConfirmedSteps(key) : NO_CONFIRMATIONS };
}

/** Applies one confirmation and saves it under `key`. A null key (tenant not known) is a no-op. */
export function applyConfirmation(
  prev: ConfirmationState,
  key: string | null,
  step: ManualSetupStep,
  done: boolean,
): ConfirmationState {
  if (!key) return prev;
  const next = new Set(syncConfirmations(prev, key).steps);
  if (done) next.add(step);
  else next.delete(step);
  writeConfirmedSteps(key, next);
  return { key, steps: next };
}
