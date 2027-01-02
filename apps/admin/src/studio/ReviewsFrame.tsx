/** The shared Archway menu around Reviews in its own window, with or without Console. */
import {
  AppFrame,
  type FrameAction,
  type FrameIconName,
  type FrameNavItem,
  type GroupedSearch,
} from "@archwayai/ui/frame";
import { followFrameAddress, isSameTabClick, useLeaveDraft } from "./DraftGuard.tsx";
import { ReviewAccessContext } from "./views/reviews/ReviewAccessGate.tsx";
import { type ComponentProps, type ReactNode, useState } from "react";
import { addressStoreId } from "./auth.ts";
import type { ConsoleFrameState } from "./console-frame.ts";
import {
  activeTab,
  resolveStudioLocation,
  STUDIO_ROUTES,
  studioHref,
  type StudioRouteId,
} from "./routes.ts";
import { useLinkHandler, useStudio, useTenant } from "./runtime.tsx";
import { InFrame, SampleModeBadge, ShadowModeBanner } from "./ui.tsx";

const ICONS: Readonly<Record<StudioRouteId, FrameIconName>> = {
  overview: "home",
  reviews: "star",
  widgets: "grid",
  collect: "mail",
  cro: "chart",
  catalog: "route",
  analytics: "trend",
  activity: "clock",
  settings: "gear",
};

/** The app's own links stay client-side. Console's are whole addresses and leave the app. */
function FrameLink({
  href,
  onClick,
  children,
  ...rest
}: ComponentProps<"a"> & { readonly href: string }) {
  const { navigate, session } = useStudio();
  const handle = useLinkHandler(navigate);
  const leave = useLeaveDraft();
  const absolute = /^https?:\/\//i.test(href);

  return (
    <a
      {...rest}
      href={href}
      data-reviews-address={absolute ? "" : undefined}
      onClick={(event) => {
        onClick?.(event);
        if (!isSameTabClick(event.nativeEvent, event.currentTarget)) return;
        if (absolute) {
          followFrameAddress(event.nativeEvent, event.currentTarget, leave);
          return;
        }
        if (!href.startsWith("/")) return;
        const url = new URL(href, window.location.origin);
        const to = resolveStudioLocation(url.pathname, url.search, "", session.basePath ?? "");
        handle(to.route, { tab: to.tab, focus: to.focus })(event);
      }}
    >
      {children}
    </a>
  );
}

export function ReviewsFrame(props: {
  readonly console: ConsoleFrameState;
  readonly host: "archway" | "shopify";
  readonly storeName?: string | undefined;
  readonly operatorName?: string | undefined;
  readonly shadowMode?: boolean | undefined;

  readonly focusBackLabel: string | undefined;
  readonly theme: {
    value: "light" | "dark" | "auto";
    onChange: (value: "light" | "dark" | "auto") => void;
  };
  readonly email: string | undefined;
  readonly search: GroupedSearch;
  readonly accountItems: readonly FrameAction[];
  readonly children: ReactNode;
}) {
  const [denied, setDenied] = useState(false);
  const { session, location, setup } = useStudio();
  const tenant = useTenant();
  const basePath = session.basePath ?? "";
  const storeId = addressStoreId();
  const href = (route: StudioRouteId, tab: string | null = null) =>
    studioHref(route, { tab, basePath, storeId });
  const loading = setup.status === "loading" || setup.refreshing === true;
  const counts =
    setup.status === "ready" && !setup.stale && setup.refreshError == null
      ? setup.data.counts
      : null;
  const item = (route: StudioRouteId): FrameNavItem => ({
    id: route,
    label: STUDIO_ROUTES[route].label,
    href: href(route),
    icon: ICONS[route],
    ...(route === "reviews"
      ? { countLoading: loading, ...(counts ? { count: counts.pendingModeration } : {}) }
      : {}),
  });
  const currentApp =
    typeof props.console === "object"
      ? props.console.apps.find((entry) => entry.slug === "reviews")
      : undefined;
  // The app picker reads its own URL even when the header has an explicit home.
  const overview = href("overview");
  const frame =
    typeof props.console === "string"
      ? props.console
      : {
          ...props.console,
          apps: props.console.apps.map((app) =>
            app.slug === "reviews" ? { ...app, url: overview } : app,
          ),
        };
  const questions: FrameNavItem = {
    id: "qa",
    label: "Questions",
    href: href("reviews", "qa"),
    icon: "contact",
    countLoading: loading,
    ...(counts ? { count: counts.pendingQuestions } : {}),
  };
  const samples: FrameNavItem = {
    id: "sampling",
    label: "Samples",
    href: href("catalog", "sampling"),
    icon: "grid",
  };
  const settingsIcons: Record<string, FrameIconName> = {
    setup: "check",
    moderation: "gear",
    integrations: "chain",
    billing: "receipt",
    config: "refresh",
  };
  const settings = STUDIO_ROUTES.settings.tabs.map((tab) => ({
    ...tab,
    icon: settingsIcons[tab.id] ?? "page",
    href: href("settings", tab.id),
  }));
  const current =
    location.route === "settings"
      ? (settings.find((t) => t.id === activeTab(location)) ?? settings[0]!)
      : location.route === "reviews" && location.tab === "qa"
        ? questions
        : location.route === "catalog" && location.tab === "sampling"
          ? samples
          : item(location.route);
  // Console lists the other apps itself. Without its answer, show the ones this deployment names.
  const withoutConsole = props.console === "none" || props.console === "unavailable";
  const otherApps: readonly FrameNavItem[] = withoutConsole
    ? session.peerApps.map((app) => ({ id: `app-${app.id}`, label: app.label, href: app.href }))
    : [];
  return (
    <AppFrame
      appSlug="reviews"
      appName={currentApp?.name ?? "Reviews"}
      console={frame}
      appHome={overview}
      {...(props.console === "none" ? { organizationName: tenant.store.name } : {})}
      nav={
        denied
          ? { kind: "menu", groups: [] }
          : location.route === "settings"
            ? {
                kind: "menu",
                currentId: current.id,
                back: { label: "Reviews", href: href("reviews") },
                groups: [{ items: settings }],
              }
            : {
                kind: "menu",
                currentId: current.id,
                groups: [
                  { items: [item("overview"), item("reviews"), questions] },
                  { label: "Collect", items: [item("collect"), samples] },
                  { label: "Show", items: [item("widgets"), item("cro"), item("catalog")] },
                  { label: "Check", items: [item("analytics"), item("activity")] },
                  ...(otherApps.length ? [{ label: "Other apps", items: otherApps }] : []),
                ],
                settings: { ...item("settings"), label: "Reviews settings" },
              }
      }
      title={current.label}
      titleBadge={session.mode === "sample" ? <SampleModeBadge /> : null}
      {...(props.focusBackLabel
        ? { back: { label: props.focusBackLabel, href: href(location.route, location.tab) } }
        : {})}
      store={{ kind: "fixed", name: props.storeName ?? tenant.store.name, host: props.host }}
      search={props.search}
      account={{
        theme: props.theme,
        ...(props.email ? { email: props.email } : {}),
        name: props.operatorName ?? session.operator.name,
        items: [
          ...(typeof props.console === "string" && session.consoleUrl
            ? [{ label: "Archway Console", href: session.consoleUrl }]
            : []),
          ...props.accountItems,
        ],
      }}
      LinkComponent={FrameLink}
      mainId="studio-main"
    >
      <InFrame value>
        <div data-route={location.route} className="min-w-0">
          <ShadowModeBanner active={props.shadowMode} />
          <ReviewAccessContext value={setDenied}>{props.children}</ReviewAccessContext>
        </div>
      </InFrame>
    </AppFrame>
  );
}
