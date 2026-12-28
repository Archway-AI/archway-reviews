import { canonicalUuid, isUuid } from "../../../../src/domain/uuid.ts";

const STORE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Validated lowercase UUID from a single `?store_id=<uuid>` query parameter, or null. */
export function storeIdParam(search: string): string | null {
  const values = new URLSearchParams(search).getAll("store_id");
  if (values.length !== 1) return null;
  const storeId = values[0]?.trim() ?? "";
  return storeId && STORE_UUID.test(storeId) ? storeId.toLowerCase() : null;
}

export interface StudioTab {
  readonly id: string;
  readonly label: string;
}

export interface StudioRoute {
  readonly id: StudioRouteId;
  readonly path: string;
  readonly label: string;
  readonly tabs: readonly StudioTab[];
}

export const STUDIO_ROUTE_IDS = [
  "overview",
  "reviews",
  "widgets",
  "collect",
  "cro",
  "catalog",
  "analytics",
  "activity",
  "settings",
] as const;
export type StudioRouteId = (typeof STUDIO_ROUTE_IDS)[number];

export const STUDIO_ROUTES: Readonly<Record<StudioRouteId, StudioRoute>> = {
  overview: { id: "overview", path: "/", label: "Overview", tabs: [] },
  reviews: {
    id: "reviews",
    path: "/reviews",
    label: "Reviews",
    tabs: [
      { id: "published", label: "All reviews" },
      { id: "queue", label: "Needs review" },
      { id: "qa", label: "Q&A" },
    ],
  },
  widgets: {
    id: "widgets",
    path: "/widgets",
    label: "Widgets",
    tabs: [
      { id: "display", label: "Display" },
      { id: "theme", label: "Theme Builder" },
      { id: "install", label: "Install" },
    ],
  },
  collect: {
    id: "collect",
    path: "/collect",
    label: "Collect",
    tabs: [
      { id: "requests", label: "Schedule" },
      { id: "email", label: "Email template" },
      { id: "sms", label: "SMS" },
      { id: "incentives", label: "Coupons" },
      { id: "qr", label: "QR codes" },
      { id: "questions", label: "Custom questions" },
    ],
  },
  cro: {
    id: "cro",
    path: "/cro",
    label: "Checkout CRO",
    tabs: [
      { id: "experiments", label: "Experiments" },
      { id: "blocks", label: "Blocks" },
    ],
  },
  catalog: {
    id: "catalog",
    path: "/catalog",
    label: "Catalog & feeds",
    tabs: [
      { id: "importers", label: "Import" },
      { id: "groups", label: "Product groups" },
      { id: "syndication", label: "Feeds" },
      { id: "sampling", label: "Sampling" },
    ],
  },
  analytics: { id: "analytics", path: "/analytics", label: "Analytics", tabs: [] },
  activity: { id: "activity", path: "/activity", label: "Activity log", tabs: [] },
  settings: {
    id: "settings",
    path: "/settings",
    label: "Settings",
    tabs: [
      { id: "setup", label: "Setup" },
      { id: "moderation", label: "Moderation" },
      { id: "integrations", label: "Integrations" },
      { id: "billing", label: "Billing" },
      { id: "config", label: "Config" },
    ],
  },
};

/** The menu order: product routes, then the utility routes. */
export const PRIMARY_ROUTE_IDS = [
  "overview",
  "reviews",
  "widgets",
  "collect",
  "cro",
  "catalog",
  "analytics",
] as const satisfies readonly StudioRouteId[];
export const UTILITY_ROUTE_IDS = [
  "activity",
  "settings",
] as const satisfies readonly StudioRouteId[];

/** Console deep links from the previous single-page admin keep working. */
export const LEGACY_ROUTE_ALIASES: Readonly<
  Record<string, { readonly route: StudioRouteId; readonly tab?: string }>
> = {
  overview: { route: "overview" },
  moderation: { route: "reviews", tab: "queue" },
  replies: { route: "reviews", tab: "published" },
  qa: { route: "reviews", tab: "qa" },
  ai: { route: "reviews", tab: "qa" },
  requests: { route: "collect", tab: "requests" },
  incentives: { route: "collect", tab: "incentives" },
  importers: { route: "catalog", tab: "importers" },
  groups: { route: "catalog", tab: "groups" },
  feeds: { route: "catalog", tab: "syndication" },
  integrations: { route: "settings", tab: "integrations" },
  profile: { route: "settings", tab: "config" },
  questions: { route: "collect", tab: "questions" },
  sms: { route: "collect", tab: "sms" },
  theme: { route: "widgets", tab: "theme" },
};

/** Tabs that moved to another route. Old `?tab=` links land on the new home. */
const MOVED_TABS: Partial<
  Record<
    StudioRouteId,
    Readonly<Record<string, { readonly route: StudioRouteId; readonly tab: string }>>
  >
> = {
  settings: { questions: { route: "collect", tab: "questions" } },
};

export interface StudioLocation {
  readonly route: StudioRouteId;
  /** A tab id valid for `route`, or null for the route's first tab. */
  readonly tab: string | null;
  /** A support link targets a decided review only on the All reviews tab. */
  readonly reviewId?: string | undefined;
  readonly focus: boolean;
  readonly embedded: boolean;
}

/** Extra `?tab=` values a route accepts, mapped to the canonical tab id. */
const TAB_ALIASES: Partial<Record<StudioRouteId, Readonly<Record<string, string>>>> = {
  reviews: { all: "published" },
};

const ROUTE_BY_PATH = new Map(Object.values(STUDIO_ROUTES).map((r) => [r.path, r.id]));

/** The canonical tab id for `tab` on `route`, or null when the route has no such tab. */
export function validTab(route: StudioRouteId, tab: string | null | undefined): string | null {
  if (!tab) return null;
  const aliases = TAB_ALIASES[route];
  const id = aliases && Object.hasOwn(aliases, tab) ? aliases[tab] : tab;
  return STUDIO_ROUTES[route].tabs.some((t) => t.id === id) ? (id ?? null) : null;
}

/**
 * Resolves a browser location to a Studio route. Canonical paths win, then legacy path aliases,
 * then a legacy `#section` fragment on the root path. Anything else opens the Overview.
 */
export function resolveStudioLocation(
  pathname: string,
  search = "",
  hash = "",
  basePath = "",
): StudioLocation {
  const params = new URLSearchParams(search);
  const embedded = params.get("embedded") === "1";
  const focus = params.get("focus") === "1";
  const prefix = basePath.replace(/\/+$/, "");
  let relativePath = pathname || "/";
  if (prefix) {
    if (relativePath === prefix || relativePath === `${prefix}/`) {
      relativePath = "/";
    } else if (relativePath.startsWith(`${prefix}/`)) {
      relativePath = relativePath.slice(prefix.length);
    }
  }
  const path =
    relativePath.length > 1 ? relativePath.replace(/\/+$/, "") || "/" : relativePath || "/";
  const canonical = ROUTE_BY_PATH.get(path);
  if (canonical) {
    const fragment = path === "/" && hash.startsWith("#") ? hash.slice(1) : "";
    const alias =
      fragment && Object.hasOwn(LEGACY_ROUTE_ALIASES, fragment)
        ? LEGACY_ROUTE_ALIASES[fragment]
        : undefined;
    if (alias) return { route: alias.route, tab: alias.tab ?? null, focus, embedded };
    const requested = params.get("tab");
    const reviews = params.getAll("review");
    if (
      canonical === "reviews" &&
      requested === "published" &&
      params.getAll("tab").length === 1 &&
      (!params.has("store_id") || storeIdParam(search) !== null) &&
      !params.has("question") &&
      reviews.length === 1 &&
      isUuid(reviews[0]!)
    ) {
      return {
        route: canonical,
        tab: requested,
        reviewId: canonicalUuid(reviews[0]!),
        focus,
        embedded,
      };
    }
    const moved = MOVED_TABS[canonical];
    const target = requested && moved && Object.hasOwn(moved, requested) ? moved[requested] : null;
    if (target) return { route: target.route, tab: target.tab, focus, embedded };
    return { route: canonical, tab: validTab(canonical, requested), focus, embedded };
  }
  const alias = Object.hasOwn(LEGACY_ROUTE_ALIASES, path.slice(1))
    ? LEGACY_ROUTE_ALIASES[path.slice(1)]
    : undefined;
  if (alias) return { route: alias.route, tab: alias.tab ?? null, focus, embedded };
  return { route: "overview", tab: null, focus, embedded };
}

/**
 * Builds an in-app href. Embedded mode keeps `?embedded=1` so the host frame stays chrome-free. With
 * `storeId` the page opens for the same store in a new tab, not for the one Console used last.
 */
export function studioHref(
  route: StudioRouteId,
  options: {
    readonly tab?: string | null;
    readonly focus?: boolean;
    readonly embedded?: boolean;
    readonly basePath?: string;
    readonly storeId?: string | null;
    readonly reviewId?: string | undefined;
  } = {},
): string {
  const params = new URLSearchParams();
  if (options.storeId) params.set("store_id", options.storeId);
  const tab = validTab(route, options.tab);
  if (tab) params.set("tab", tab);
  if (route === "reviews" && tab === "published" && options.reviewId && isUuid(options.reviewId))
    params.set("review", canonicalUuid(options.reviewId));
  if (options.focus) params.set("focus", "1");
  if (options.embedded) params.set("embedded", "1");
  const query = params.toString();
  const prefix = (options.basePath ?? "").replace(/\/+$/, "");
  const routePath = STUDIO_ROUTES[route].path;
  const fullPath = prefix ? (routePath === "/" ? prefix : `${prefix}${routePath}`) : routePath;
  return `${fullPath}${query ? `?${query}` : ""}`;
}

export function activeTab(location: StudioLocation): string | null {
  return location.tab ?? STUDIO_ROUTES[location.route].tabs[0]?.id ?? null;
}
