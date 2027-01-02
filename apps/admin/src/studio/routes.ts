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
      { id: "queue", label: "Waiting" },
      { id: "qa", label: "Questions" },
    ],
  },
  widgets: {
    id: "widgets",
    path: "/widgets",
    label: "Widgets",
    tabs: [
      { id: "display", label: "Widgets" },
      { id: "theme", label: "Look" },
      { id: "install", label: "Add to your store" },
    ],
  },
  collect: {
    id: "collect",
    path: "/collect",
    label: "Requests",
    tabs: [
      { id: "requests", label: "Schedule" },
      { id: "email", label: "Email" },
      { id: "sms", label: "Text messages" },
      { id: "incentives", label: "Thank-you codes" },
      { id: "qr", label: "QR codes" },
      { id: "questions", label: "Questions for buyers" },
    ],
  },
  cro: {
    id: "cro",
    path: "/cro",
    label: "Checkout",
    tabs: [
      { id: "experiments", label: "Experiments" },
      { id: "blocks", label: "Blocks" },
    ],
  },
  catalog: {
    id: "catalog",
    path: "/catalog",
    label: "Catalog and feeds",
    tabs: [
      { id: "importers", label: "Import" },
      { id: "groups", label: "Product groups" },
      { id: "syndication", label: "Feeds" },
      { id: "sampling", label: "Samples" },
    ],
  },
  analytics: { id: "analytics", path: "/analytics", label: "Reports", tabs: [] },
  activity: { id: "activity", path: "/activity", label: "Activity", tabs: [] },
  settings: {
    id: "settings",
    path: "/settings",
    label: "Settings",
    tabs: [
      { id: "setup", label: "Setup" },
      { id: "moderation", label: "Review rules" },
      { id: "integrations", label: "Services" },
      { id: "billing", label: "Billing" },
      { id: "privacy", label: "Privacy requests" },
      { id: "config", label: "Import and export" },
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

/** A search result is transient. Keep customer text out of URLs and history. */
export type SearchTarget =
  | { kind: "review"; id: string; query: string }
  | { kind: "product"; id: string; name: string | null }
  | { kind: "question"; id: string };

export interface StudioLocation {
  readonly target?: SearchTarget;
  readonly route: StudioRouteId;
  /** A tab id valid for `route`, or null for the route's first tab. */
  readonly tab: string | null;
  readonly focus: boolean;
  readonly embedded: boolean;
}

/** Extra `?tab=` values a route accepts, mapped to the canonical tab id. */
const TAB_ALIASES: Partial<Record<StudioRouteId, Readonly<Record<string, string>>>> = {
  reviews: { all: "published" },
};

/** Query params that name the store a page belongs to. Dropping one lands the session in the wrong store. */
export const ADDRESS_PARAMS = ["shop", "host", "store_id"] as const;

/** A review or question id carried in a link. Bounded and plain, so it is safe in a URL and an element id. */
const ITEM_ID = /^[\w.:-]{1,128}$/;

/** Which list tab opens which kind of linked item. The query param is named after the kind. */
const ITEM_LINKS = {
  review: { tab: "published" },
  question: { tab: "qa" },
} as const satisfies Record<"review" | "question", { readonly tab: string }>;

/** The review or question a Reviews URL names with `?review=` or `?question=`, when its tab shows it. */
function linkedItem(
  route: StudioRouteId,
  tab: string | null,
  params: URLSearchParams,
): { readonly target: SearchTarget } | null {
  if (route !== "reviews") return null;
  const shown = tab ?? STUDIO_ROUTES.reviews.tabs[0]?.id;
  const review = params.get("review");
  if (shown === ITEM_LINKS.review.tab && review && ITEM_ID.test(review))
    return { target: { kind: "review", id: review, query: "" } };
  const question = params.get("question");
  if (shown === ITEM_LINKS.question.tab && question && ITEM_ID.test(question))
    return { target: { kind: "question", id: question } };
  return null;
}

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
    const moved = MOVED_TABS[canonical];
    const target = requested && moved && Object.hasOwn(moved, requested) ? moved[requested] : null;
    if (target) return { route: target.route, tab: target.tab, focus, embedded };
    const tab = validTab(canonical, requested);
    return { route: canonical, tab, focus, embedded, ...linkedItem(canonical, tab, params) };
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
  } = {},
): string {
  const params = new URLSearchParams();
  if (options.storeId) params.set("store_id", options.storeId);
  const tab = validTab(route, options.tab);
  if (tab) params.set("tab", tab);
  if (options.focus) params.set("focus", "1");
  if (options.embedded) params.set("embedded", "1");
  const query = params.toString();
  const prefix = (options.basePath ?? "").replace(/\/+$/, "");
  const routePath = STUDIO_ROUTES[route].path;
  const fullPath = prefix ? (routePath === "/" ? prefix : `${prefix}${routePath}`) : routePath;
  return `${fullPath}${query ? `?${query}` : ""}`;
}

/**
 * The href of a review or question inside Reviews. The Delivery Log renders it as a link, and a click
 * navigates in the page instead. It keeps the store addressing (`shop`, `host`, `store_id`) and
 * `embedded` from `search`, so a new tab or a Shopify or Console frame opens the same store.
 */
export function studioItemHref(
  item: { readonly kind: "review" | "question"; readonly id: string },
  options: { readonly basePath?: string; readonly search?: string } = {},
): string {
  const base = studioHref("reviews", {
    tab: ITEM_LINKS[item.kind].tab,
    basePath: options.basePath ?? "",
  });
  const url = new URL(base, "https://studio.invalid");
  const current = new URLSearchParams(options.search ?? "");
  for (const key of [...ADDRESS_PARAMS, "embedded"]) {
    const value = current.get(key);
    if (value) url.searchParams.set(key, value);
  }
  url.searchParams.set(item.kind, item.id);
  return url.pathname + url.search;
}

export function activeTab(location: StudioLocation): string | null {
  return location.tab ?? STUDIO_ROUTES[location.route].tabs[0]?.id ?? null;
}
