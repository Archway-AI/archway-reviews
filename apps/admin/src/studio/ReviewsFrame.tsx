/** The shared Archway menu around Reviews in its own window, with or without Console. */
import {
  AppFrame,
  type FrameAction,
  type FrameIconName,
  type FrameNavItem,
} from "@archwayai/ui/frame";
import { Children, isValidElement, type ComponentProps, type ReactNode } from "react";
import { storeIdParam } from "./auth.ts";
import type { ConsoleFrameState } from "./console-frame.ts";
import {
  PRIMARY_ROUTE_IDS,
  resolveStudioLocation,
  STUDIO_ROUTES,
  studioHref,
  type StudioRouteId,
} from "./routes.ts";
import { useLinkHandler, useStudio, useTenant } from "./runtime.tsx";
import type { SetupProgress } from "./setup.ts";
import { formatCount } from "./shell-chrome.ts";
import { InFrame, ShadowModeBanner } from "./ui.tsx";

const ICONS: Readonly<Record<StudioRouteId, FrameIconName>> = {
  overview: "home",
  reviews: "star",
  widgets: "grid",
  collect: "mail",
  cro: "chart",
  catalog: "route",
  activity: "clock",
  settings: "gear",
};

function formatFrameLinkChildren(children: ReactNode): ReactNode {
  return Children.map(children, (child) => {
    if (!isValidElement(child) || typeof child.type !== "function") return child;
    const props = child.props as Record<string, unknown>;
    if (
      typeof props["value"] === "number" &&
      Number.isFinite(props["value"]) &&
      props["value"] > 0 &&
      !("href" in props) &&
      !("name" in props) &&
      !("slug" in props) &&
      !("kind" in props)
    ) {
      const formatted = formatCount(props["value"]);
      const atLeast = props["atLeast"] === true;
      return (
        <span className="aui-frame-count">
          {atLeast ? (
            <>
              <span aria-hidden="true">{formatted}+</span>
              <span className="aui-frame-sr">at least {formatted}</span>
            </>
          ) : (
            formatted
          )}
        </span>
      );
    }
    return child;
  });
}

/** The app's own links stay client-side. Console's are whole addresses and leave the app. */
function FrameLink({
  href,
  onClick,
  children,
  ...rest
}: ComponentProps<"a"> & { readonly href: string }) {
  const { navigate, session } = useStudio();
  const handle = useLinkHandler(navigate);
  const formattedChildren = formatFrameLinkChildren(children);
  return (
    <a
      {...rest}
      href={href}
      onClick={(event) => {
        onClick?.(event);
        if (!href.startsWith("/")) return;
        const url = new URL(href, window.location.origin);
        const to = resolveStudioLocation(url.pathname, url.search, "", session.basePath ?? "");
        handle(to.route, { tab: to.tab, focus: to.focus })(event);
      }}
    >
      {formattedChildren}
    </a>
  );
}

export function ReviewsFrame(props: {
  readonly console: ConsoleFrameState;
  readonly host: "archway" | "shopify";
  readonly storeName?: string | undefined;
  readonly operatorName?: string | undefined;
  readonly shadowMode?: boolean | undefined;
  readonly progress: SetupProgress | null;
  readonly pendingCount: number | null;
  readonly focusBackLabel: string | undefined;
  readonly onOpenCommands: () => void;
  readonly accountItems: readonly FrameAction[];
  readonly children: ReactNode;
}) {
  const { session, location } = useStudio();
  const tenant = useTenant();
  const basePath = session.basePath ?? "";
  const storeId = typeof window === "undefined" ? null : storeIdParam(window.location.search);
  const href = (route: StudioRouteId, tab: string | null = null) =>
    studioHref(route, { tab, basePath, storeId });
  const item = (route: StudioRouteId): FrameNavItem => ({
    id: route,
    label: STUDIO_ROUTES[route].label,
    href: href(route),
    icon: ICONS[route],
    ...(route === "reviews" && props.pendingCount ? { count: props.pendingCount } : {}),
  });
  const { progress } = props;
  const finishSetup: readonly FrameNavItem[] =
    progress && !progress.complete
      ? [
          {
            id: "finish-setup",
            label: `Finish setup (${progress.completed}/${progress.total})`,
            href: href("settings", "setup"),
            icon: "check",
          },
        ]
      : [];
  // Console lists the other apps itself. Without its answer, show the ones this deployment names.
  const withoutConsole = props.console === "none" || props.console === "unavailable";
  const otherApps: readonly FrameNavItem[] = withoutConsole
    ? session.peerApps.map((app) => ({ id: `app-${app.id}`, label: app.label, href: app.href }))
    : [];
  return (
    <AppFrame
      appSlug="reviews"
      appName="Reviews"
      console={props.console}
      nav={{
        kind: "menu",
        currentId: location.route,
        groups: [
          { items: [...PRIMARY_ROUTE_IDS.map(item), ...finishSetup] },
          { items: [item("activity")] },
          ...(otherApps.length > 0 ? [{ label: "Other apps", items: otherApps }] : []),
        ],
        settings: item("settings"),
      }}
      title={STUDIO_ROUTES[location.route].label}
      {...(props.focusBackLabel
        ? { back: { label: props.focusBackLabel, href: href(location.route, location.tab) } }
        : {})}
      store={{ kind: "fixed", name: props.storeName ?? tenant.store.name, host: props.host }}
      search={{ label: "Jump to", shortcut: "⌘K", onOpen: props.onOpenCommands }}
      account={{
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
          {props.children}
        </div>
      </InFrame>
    </AppFrame>
  );
}
