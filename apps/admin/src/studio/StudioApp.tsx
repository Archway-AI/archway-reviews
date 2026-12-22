import {
  ArchwayMark,
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarTrigger,
  useSidebar,
} from "@archwayai/ui";
import { THEME_STORAGE_KEY } from "@archwayai/ui/persistence";
import {
  Activity,
  AppWindow,
  ArrowLeft,
  ArrowUpRight,
  BarChart3,
  ChevronDown,
  ChevronRight,
  Home,
  LayoutGrid,
  ListChecks,
  LogIn,
  LogOut,
  Mail,
  MessageSquareText,
  Moon,
  Search,
  Settings,
  Share2,
  Sun,
} from "lucide-react";
import {
  type ComponentType,
  type MouseEvent,
  type ReactNode,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import type { ReviewsAdminClient } from "../client.ts";
import {
  safeLocalStorage,
  safeSetItem,
  StorageUnavailableError,
  type StudioAuth,
  type StudioAuthStatus,
} from "./auth.ts";
import {
  PRIMARY_ROUTE_IDS,
  STUDIO_ROUTES,
  type StudioLocation,
  type StudioRouteId,
  UTILITY_ROUTE_IDS,
  resolveStudioLocation,
  studioHref,
} from "./routes.ts";
import {
  type NavigateOptions,
  type Notice,
  RefreshBanner,
  StudioProvider,
  type StudioRuntime,
  type TenantBinding,
  useNotices,
  useStudio,
  useTenant,
} from "./runtime.tsx";
import type { StudioSession } from "./session.ts";
import {
  type ManualSetupStep,
  applyConfirmation,
  type ConfirmationState,
  syncConfirmations,
  type SetupProgress,
  setupProgress,
} from "./setup.ts";

declare module "react" {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace JSX {
    interface IntrinsicElements {
      "ui-nav-menu": { children?: ReactNode };
    }
  }
}

export type StudioViews = Readonly<Record<StudioRouteId, ComponentType>>;

export { SETUP_STATUS_KEY } from "./runtime.tsx";

const ROUTE_ICONS: Readonly<Record<StudioRouteId, ComponentType<{ className?: string }>>> = {
  overview: Home,
  reviews: MessageSquareText,
  widgets: LayoutGrid,
  collect: Mail,
  cro: BarChart3,
  catalog: Share2,
  activity: Activity,
  settings: Settings,
};

/** Focus mode returns to the page it was opened from. */
const FOCUS_BACK: Partial<Record<StudioRouteId, string>> = {
  widgets: "Back to Widgets",
  settings: "Back to Settings",
};

function currentLocation(basePath = ""): StudioLocation {
  if (typeof window === "undefined") return resolveStudioLocation("/", "", "", basePath);
  return resolveStudioLocation(
    window.location.pathname,
    window.location.search,
    window.location.hash,
    basePath,
  );
}

function readThemeMode(): "light" | "dark" {
  if (typeof document === "undefined") return "light";
  return document.documentElement.getAttribute("data-ds-mode") === "dark" ? "dark" : "light";
}

function useThemeMode(): readonly ["light" | "dark", () => void] {
  const [mode, setMode] = useState<"light" | "dark">("light");
  useEffect(() => setMode(readThemeMode()), []);
  const toggle = useCallback(() => {
    const next = readThemeMode() === "dark" ? "light" : "dark";
    document.documentElement.setAttribute("data-ds-mode", next);
    // Storage may be blocked in an embedded frame; the toggle still applies to this page.
    safeSetItem(safeLocalStorage(), THEME_STORAGE_KEY, next);
    setMode(next);
  }, []);
  return [mode, toggle];
}

function ThemeToggle() {
  const [mode, toggle] = useThemeMode();
  const label = mode === "dark" ? "Switch to light mode" : "Switch to dark mode";
  return (
    <Button size="sm" variant="ghost" aria-label={label} title={label} onClick={toggle}>
      {mode === "dark" ? (
        <Sun aria-hidden="true" className="size-4" />
      ) : (
        <Moon aria-hidden="true" className="size-4" />
      )}
    </Button>
  );
}

function ModeBadge({ session }: { readonly session: StudioSession }) {
  return (
    <Badge tone={session.mode === "live" ? "ok" : "accent"} data-workspace-mode={session.mode}>
      {session.mode === "live" ? "Live store" : "Sample data"}
    </Badge>
  );
}

/** Intercepts plain left clicks on in-app links so navigation stays client-side. */
function useLinkHandler(navigate: StudioRuntime["navigate"]) {
  return useCallback(
    (route: StudioRouteId, options?: NavigateOptions) => (event: MouseEvent<HTMLAnchorElement>) => {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      )
        return;
      event.preventDefault();
      navigate(route, options);
    },
    [navigate],
  );
}

/**
 * The active store is bound to the authenticated API context, so it is plain text, never a switcher.
 * Live sessions show the store the authenticated setup payload names.
 */
function StoreLabel() {
  const tenant = useTenant();
  return (
    <span
      data-store-name=""
      data-tenant-state={tenant.state}
      className="truncate text-sm font-medium text-ds-foreground"
    >
      {tenant.store.name}
    </span>
  );
}

const AuthContext = createContext<StudioAuth | null>(null);

function SignOutButton() {
  const auth = useContext(AuthContext);
  const status = useAuthStatus(auth);
  if (!auth?.oidc || status !== "signed-in") return null;
  return (
    <Button
      size="sm"
      variant="ghost"
      data-sign-out=""
      aria-label="Sign out"
      className="ml-auto shrink-0"
      onClick={() => auth.signOut()}
    >
      <LogOut aria-hidden="true" className="size-4" />
      <span className="archway-shell__label">Sign out</span>
    </Button>
  );
}

interface Command {
  readonly id: string;
  readonly label: string;
  readonly group: "Sections" | "Actions";
  readonly run: () => void;
}

function useCommands(setupIncomplete: boolean): readonly Command[] {
  const { navigate, setFocus, session } = useStudio();
  return useMemo(() => {
    const sections: Command[] = [];
    for (const route of [...PRIMARY_ROUTE_IDS, ...UTILITY_ROUTE_IDS]) {
      const def = STUDIO_ROUTES[route];
      sections.push({
        id: `go:${route}`,
        label: def.label,
        group: "Sections",
        run: () => navigate(route),
      });
      for (const tab of def.tabs)
        sections.push({
          id: `go:${route}:${tab.id}`,
          label: `${def.label} / ${tab.label}`,
          group: "Sections",
          run: () => navigate(route, { tab: tab.id }),
        });
    }
    const actions: Command[] = [
      {
        id: "act:queue",
        label: "Moderate pending reviews",
        group: "Actions",
        run: () => navigate("reviews", { tab: "queue" }),
      },
      {
        id: "act:reply",
        label: "Reply to a published review",
        group: "Actions",
        run: () => navigate("reviews", { tab: "published" }),
      },
      {
        id: "act:widgets",
        label: "Edit widgets in focus mode",
        group: "Actions",
        run: () => {
          navigate("widgets");
          setFocus(true);
        },
      },
      {
        id: "act:import",
        label: "Import reviews from another app",
        group: "Actions",
        run: () => navigate("catalog", { tab: "importers" }),
      },
      {
        id: "act:config",
        label: "Edit advanced config",
        group: "Actions",
        run: () => navigate("settings", { tab: "config" }),
      },
      ...(setupIncomplete
        ? [
            {
              id: "act:setup",
              label: "Finish setup",
              group: "Actions" as const,
              run: () => navigate("settings", { tab: "setup" }),
            },
          ]
        : []),
      ...(session.consoleUrl
        ? [
            {
              id: "act:console",
              label: "Return to Archway Console",
              group: "Actions" as const,
              run: () => window.location.assign(session.consoleUrl ?? "/"),
            },
          ]
        : []),
    ];
    return [...sections, ...actions];
  }, [navigate, setFocus, session.consoleUrl, setupIncomplete]);
}

export function CommandDialog(props: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly commands: readonly Command[];
}) {
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const needle = query.trim().toLowerCase();
  const matches = needle
    ? props.commands.filter((c) => c.label.toLowerCase().includes(needle))
    : props.commands;
  const close = (command?: Command) => {
    props.onOpenChange(false);
    setQuery("");
    setCursor(0);
    command?.run();
  };
  return (
    <Dialog open={props.open} onOpenChange={(open) => (open ? props.onOpenChange(true) : close())}>
      <DialogContent className="w-[calc(100vw-2rem)] max-w-lg p-0">
        <DialogTitle className="sr-only">Quick jump</DialogTitle>
        <DialogDescription className="sr-only">
          Search sections and actions, then press Enter.
        </DialogDescription>
        <div className="flex items-center gap-2 border-b border-ds-line px-3 py-2.5">
          <Search aria-hidden="true" className="size-4 shrink-0 text-ds-muted" />
          <input
            autoFocus
            role="combobox"
            aria-expanded="true"
            aria-controls="studio-command-list"
            aria-activedescendant={matches[cursor] ? `cmd-${matches[cursor].id}` : undefined}
            placeholder="Jump to a section or action…"
            className="min-w-0 flex-1 bg-transparent text-sm text-ds-foreground outline-none"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setCursor(0);
            }}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                setCursor((c) => Math.min(c + 1, Math.max(matches.length - 1, 0)));
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                setCursor((c) => Math.max(c - 1, 0));
              } else if (event.key === "Enter" && matches[cursor]) {
                event.preventDefault();
                close(matches[cursor]);
              }
            }}
          />
        </div>
        <ul
          id="studio-command-list"
          role="listbox"
          aria-label="Results"
          className="max-h-80 overflow-y-auto p-1.5"
        >
          {matches.length === 0 ? (
            <li className="px-3 py-6 text-center text-sm text-ds-muted">No matches.</li>
          ) : (
            matches.map((command, index) => (
              <li
                key={command.id}
                id={`cmd-${command.id}`}
                role="option"
                aria-selected={index === cursor}
                className={`flex cursor-pointer items-center justify-between gap-3 rounded-ds-sm px-3 py-2 text-sm ${index === cursor ? "bg-ds-hover text-ds-foreground" : "text-ds-muted"}`}
                onMouseEnter={() => setCursor(index)}
                onClick={() => close(command)}
              >
                <span className="min-w-0 truncate">{command.label}</span>
                <span className="shrink-0 text-xs text-ds-dim">{command.group}</span>
              </li>
            ))
          )}
        </ul>
      </DialogContent>
    </Dialog>
  );
}

function QuickJumpButton({ onOpen }: { readonly onOpen: () => void }) {
  return (
    <Button
      size="sm"
      variant="secondary"
      onClick={onOpen}
      aria-label="Quick jump"
      aria-keyshortcuts="Meta+K Control+K"
    >
      <Search aria-hidden="true" className="size-3.5" />
      <span className="hidden sm:inline">Jump to</span>
      <kbd className="hidden rounded border border-ds-line px-1 text-[0.6875rem] text-ds-muted md:inline">
        ⌘K
      </kbd>
    </Button>
  );
}

function RailLink(props: {
  readonly route: StudioRouteId;
  readonly active: boolean;
  readonly count?: number | null;
  readonly indent?: boolean;
}) {
  const { session, location, navigate } = useStudio();
  const { setOpenMobile } = useSidebar();
  const onClick = useLinkHandler((route, options) => {
    setOpenMobile(false);
    navigate(route, options);
  });
  const def = STUDIO_ROUTES[props.route];
  const Icon = ROUTE_ICONS[props.route];
  return (
    <SidebarMenuItem>
      <SidebarMenuButton asChild isActive={props.active} tooltip={def.label}>
        <a
          href={studioHref(props.route, {
            embedded: location.embedded,
            basePath: session.basePath ?? "",
          })}
          aria-current={props.active ? "page" : undefined}
          data-rail-route={props.route}
          onClick={onClick(props.route)}
          className={props.indent ? "pl-4" : undefined}
        >
          <Icon className="size-4 shrink-0" aria-hidden="true" />
          <span className="archway-shell__label min-w-0 flex-1 truncate">{def.label}</span>
          {typeof props.count === "number" && props.count > 0 ? (
            <span
              data-rail-count=""
              className="archway-shell__rail-hidden text-xs tabular-nums text-ds-muted"
            >
              {props.count}
            </span>
          ) : null}
        </a>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}

function FinishSetupCue({ progress }: { readonly progress: SetupProgress | null }) {
  const { navigate } = useStudio();
  const { setOpenMobile } = useSidebar();
  if (!progress || progress.complete) return null;
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        data-finish-setup=""
        tooltip="Finish setup"
        onClick={() => {
          setOpenMobile(false);
          navigate("settings", { tab: "setup" });
        }}
      >
        <ListChecks className="size-4 shrink-0 text-ds-accent" aria-hidden="true" />
        <span className="archway-shell__label min-w-0 flex-1 truncate">
          Finish setup ({progress.completed}/{progress.total})
        </span>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}

function ExternalRailLink(props: {
  readonly href: string;
  readonly label: string;
  readonly icon: ComponentType<{ className?: string }>;
  readonly peer?: string;
}) {
  const Icon = props.icon;
  return (
    <SidebarMenuItem>
      <SidebarMenuButton asChild tooltip={props.label}>
        <a
          href={props.href}
          rel="noopener"
          {...(props.peer ? { "data-peer-app": props.peer } : {})}
        >
          <Icon className="size-4 shrink-0" aria-hidden="true" />
          <span className="archway-shell__label min-w-0 flex-1 truncate">{props.label}</span>
          {props.peer ? (
            <ChevronRight
              className="archway-shell__rail-hidden size-3.5 text-ds-dim"
              aria-hidden="true"
            />
          ) : null}
        </a>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}

export function StudioRail(props: {
  readonly progress: SetupProgress | null;
  readonly pendingCount: number | null;
}) {
  const { session, location } = useStudio();
  const multiApp = session.peerApps.length > 0;
  const reviewsLinks = PRIMARY_ROUTE_IDS.map((route) => (
    <RailLink
      key={route}
      route={route}
      active={location.route === route}
      count={route === "reviews" ? props.pendingCount : null}
      indent={multiApp}
    />
  ));
  return (
    <Sidebar>
      <SidebarHeader>
        <span className="archway-shell__label truncate text-xs font-medium tracking-wide text-ds-muted uppercase">
          {multiApp ? "Archway" : "Reviews"}
        </span>
      </SidebarHeader>
      <SidebarContent>
        <nav
          aria-label="Studio"
          data-rail={multiApp ? "multi-app" : "single-app"}
          className="min-w-0"
        >
          <SidebarMenu>
            {multiApp && session.consoleUrl ? (
              <ExternalRailLink href={session.consoleUrl} label="Home" icon={Home} />
            ) : null}
            {multiApp ? (
              <li className="min-w-0" data-rail-group="reviews">
                <span className="archway-shell__label flex items-center gap-1.5 px-2.5 pt-2 pb-1 text-xs font-semibold text-ds-foreground">
                  <ChevronDown className="size-3.5" aria-hidden="true" />
                  Reviews
                </span>
                <ul className="archway-shell__menu">
                  {reviewsLinks}
                  <FinishSetupCue progress={props.progress} />
                </ul>
              </li>
            ) : (
              <>
                {reviewsLinks}
                <FinishSetupCue progress={props.progress} />
              </>
            )}
            {multiApp
              ? session.peerApps.map((app) => (
                  <ExternalRailLink
                    key={app.id}
                    href={app.href}
                    label={app.label}
                    icon={AppWindow}
                    peer={app.id}
                  />
                ))
              : null}
            {multiApp && session.consoleUrl ? (
              <ExternalRailLink
                href={
                  new URL(
                    "apps",
                    session.consoleUrl.endsWith("/")
                      ? session.consoleUrl
                      : `${session.consoleUrl}/`,
                  ).href
                }
                label="Apps"
                icon={LayoutGrid}
              />
            ) : null}
          </SidebarMenu>
          <div role="separator" className="mx-2.5 my-2 border-t border-ds-line" />
          <SidebarMenu>
            {UTILITY_ROUTE_IDS.map((route) => (
              <RailLink key={route} route={route} active={location.route === route} />
            ))}
          </SidebarMenu>
        </nav>
      </SidebarContent>
      <SidebarFooter>
        <div data-operator="" className="flex min-w-0 items-center gap-2 px-1 py-1">
          <span
            aria-hidden="true"
            className="grid size-7 shrink-0 place-items-center rounded-full bg-ds-accent-soft text-xs font-semibold text-ds-accent"
          >
            {session.operator.initials}
          </span>
          <span className="archway-shell__label min-w-0 truncate text-sm text-ds-foreground">
            {session.operator.name}
          </span>
          <SignOutButton />
        </div>
      </SidebarFooter>
    </Sidebar>
  );
}

function Breadcrumb({ location }: { readonly location: StudioLocation }) {
  const def = STUDIO_ROUTES[location.route];
  return (
    <nav aria-label="Breadcrumb" className="hidden min-w-0 md:block">
      <ol className="flex min-w-0 items-center gap-1.5 text-sm">
        <li className="text-ds-muted">Reviews</li>
        <li aria-hidden="true" className="text-ds-dim">
          /
        </li>
        <li
          aria-current="page"
          data-breadcrumb={location.route}
          className="truncate font-medium text-ds-foreground"
        >
          {def.label}
        </li>
      </ol>
    </nav>
  );
}

function StandaloneHeader(props: { readonly onOpenCommands: () => void }) {
  const { session, location, setFocus } = useStudio();
  const back = location.focus ? FOCUS_BACK[location.route] : undefined;
  return (
    <header className="archway-shell__header" data-studio-header="standalone">
      <div className="archway-shell__header-left">
        {back ? (
          <Button size="sm" variant="ghost" data-focus-back="" onClick={() => setFocus(false)}>
            <ArrowLeft aria-hidden="true" className="size-4" />
            {back}
          </Button>
        ) : (
          <>
            <SidebarTrigger aria-label="Toggle sidebar" />
            <span className="hidden shrink-0 sm:inline-flex" aria-hidden="true">
              <ArchwayMark />
            </span>
            <StoreLabel />
            <span aria-hidden="true" className="hidden text-ds-dim md:inline">
              ·
            </span>
            <Breadcrumb location={location} />
          </>
        )}
      </div>
      <div className="archway-shell__header-right">
        <ModeBadge session={session} />
        <QuickJumpButton onOpen={props.onOpenCommands} />
        {session.consoleUrl ? (
          <a
            href={session.consoleUrl}
            className="hidden items-center gap-1 rounded-ds-sm px-2 py-1 text-sm text-ds-muted hover:bg-ds-hover hover:text-ds-foreground lg:inline-flex"
            data-console-link=""
          >
            Archway Console
            <ArrowUpRight aria-hidden="true" className="size-3.5" />
          </a>
        ) : null}
        <ThemeToggle />
      </div>
    </header>
  );
}

export function EmbeddedNav() {
  const { session, location, navigate } = useStudio();
  const onClick = useLinkHandler(navigate);
  return (
    <nav
      aria-label="Reviews"
      data-embedded-nav=""
      className="min-w-0 overflow-x-auto border-b border-ds-line px-3"
    >
      <ul className="flex w-max min-w-full gap-1 py-1.5">
        {[...PRIMARY_ROUTE_IDS, ...UTILITY_ROUTE_IDS].map((route) => {
          const active = location.route === route;
          return (
            <li key={route}>
              <a
                href={studioHref(route, { embedded: true, basePath: session.basePath ?? "" })}
                aria-current={active ? "page" : undefined}
                onClick={onClick(route)}
                className={`block rounded-ds-sm px-2.5 py-1.5 text-sm whitespace-nowrap ${active ? "bg-ds-card font-medium text-ds-foreground shadow-sm" : "text-ds-muted hover:bg-ds-hover hover:text-ds-foreground"}`}
              >
                {STUDIO_ROUTES[route].label}
              </a>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

/** Shopify App Bridge 4 renders this declarative menu in the Shopify Admin sidebar. */
export function ShopifyNavMenu() {
  const { session } = useStudio();
  const basePath = session.basePath ?? "";
  return (
    <ui-nav-menu>
      <a href="/" rel="home">
        Overview
      </a>
      {basePath ? <a href={basePath}>Reviews overview</a> : null}
      {[...PRIMARY_ROUTE_IDS.slice(1), ...UTILITY_ROUTE_IDS].map((route) => (
        <a key={route} href={studioHref(route, { basePath })}>
          {STUDIO_ROUTES[route].label}
        </a>
      ))}
    </ui-nav-menu>
  );
}

function UtilityHeader(props: { readonly onOpenCommands: () => void }) {
  const { session, location, setFocus } = useStudio();
  const back = location.focus ? FOCUS_BACK[location.route] : undefined;
  return (
    <header className="archway-shell__header" data-studio-header="embedded">
      <div className="archway-shell__header-left">
        {back ? (
          <Button size="sm" variant="ghost" data-focus-back="" onClick={() => setFocus(false)}>
            <ArrowLeft aria-hidden="true" className="size-4" />
            {back}
          </Button>
        ) : (
          <StoreLabel />
        )}
      </div>
      <div className="archway-shell__header-right">
        <ModeBadge session={session} />
        <QuickJumpButton onOpen={props.onOpenCommands} />
        <ThemeToggle />
      </div>
    </header>
  );
}

function NoticeRegion({
  notices,
  dismiss,
}: {
  readonly notices: readonly Notice[];
  readonly dismiss: (id: number) => void;
}) {
  return (
    <div
      aria-live="polite"
      className="pointer-events-none fixed top-14 right-3 left-3 z-50 flex flex-col items-end gap-2 sm:left-auto sm:w-96"
    >
      {notices.map((notice) => (
        <div
          key={notice.id}
          role={notice.tone === "err" ? "alert" : "status"}
          className={`pointer-events-auto w-full min-w-0 rounded-ds-md border bg-ds-card p-3 text-sm shadow-md [overflow-wrap:anywhere] ${notice.tone === "err" ? "border-ds-danger" : notice.tone === "warn" ? "border-ds-warning" : "border-ds-line"}`}
        >
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="font-medium text-ds-foreground">{notice.title}</p>
              {notice.description ? (
                <p className="mt-0.5 text-ds-muted">{notice.description}</p>
              ) : null}
            </div>
            <button
              type="button"
              aria-label="Dismiss"
              className="text-ds-muted hover:text-ds-foreground"
              onClick={() => dismiss(notice.id)}
            >
              ×
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}

function StudioFrame(props: {
  readonly views: StudioViews;
  readonly notices: readonly Notice[];
  readonly dismiss: (id: number) => void;
}) {
  const { session, location, setup, confirmedSteps } = useStudio();
  const { setRail } = useSidebar();
  const [commandsOpen, setCommandsOpen] = useState(false);
  const setupData = setup.status === "ready" ? setup.data : null;
  const progress = setupData
    ? setupProgress(setupData, confirmedSteps, session.shopifyApiKey, session.publicApiUrl)
    : null;
  const pendingCount = setupData ? setupData.counts.pendingModeration : null;
  const commands = useCommands(progress !== null && !progress.complete);

  useEffect(() => {
    if (location.focus) setRail(true);
  }, [location.focus, setRail]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setCommandsOpen((open) => !open);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const View = props.views[location.route];
  const openCommands = () => setCommandsOpen(true);
  return (
    <div
      className="archway-shell"
      data-studio-mode={
        session.shopifyEmbedded ? "shopify" : session.embedded ? "embedded" : "standalone"
      }
      data-embedded={session.embedded ? "true" : undefined}
      data-focus={location.focus ? "true" : undefined}
      {...(location.focus ? { "data-rail": "true" } : {})}
    >
      <a href="#studio-main" className="archway-shell__skip">
        Skip to main content
      </a>
      {session.embedded ? null : <StudioRail progress={progress} pendingCount={pendingCount} />}
      {session.embedded ? (
        <UtilityHeader onOpenCommands={openCommands} />
      ) : (
        <StandaloneHeader onOpenCommands={openCommands} />
      )}
      <main id="studio-main" className="archway-shell__content min-w-0" data-route={location.route}>
        {session.shopifyEmbedded ? <ShopifyNavMenu /> : null}
        {session.embedded && !session.shopifyEmbedded ? <EmbeddedNav /> : null}
        <RefreshBanner />
        <View />
      </main>
      <CommandDialog open={commandsOpen} onOpenChange={setCommandsOpen} commands={commands} />
      <NoticeRegion notices={props.notices} dismiss={props.dismiss} />
    </div>
  );
}

export interface StudioAppProps {
  readonly session: StudioSession;
  readonly client: ReviewsAdminClient;
  readonly views: StudioViews;
  /** Fixed location for server renders and tests; the browser reads `window.location`. */
  readonly initialLocation?: StudioLocation;
  readonly preload?: ReadonlyMap<string, unknown>;
  /** Console sign-in for standalone live Studio. Omit in sample mode and inside Shopify. */
  readonly auth?: StudioAuth;
  /** The last `/auth/callback` did not produce a token. */
  readonly signInFailed?: boolean;
}

const NO_AUTH_SUBSCRIBE = () => () => {};

function useAuthStatus(auth: StudioAuth | null | undefined): StudioAuthStatus {
  return useSyncExternalStore(
    auth ? auth.subscribe : NO_AUTH_SUBSCRIBE,
    () => auth?.status() ?? "signed-in",
    () => auth?.status() ?? "signed-in",
  );
}

/** What a standalone live session shows instead of the Studio when it has no usable credential. */
export function authGate(
  session: StudioSession,
  status: StudioAuthStatus,
): "studio" | "sign-in" | "unauthenticated" {
  if (session.mode !== "live" || session.shopifyEmbedded) return "studio";
  if (session.oidc) return status === "signed-in" ? "studio" : "sign-in";
  return status === "unauthorized" ? "unauthenticated" : "studio";
}

function AuthScreen(props: {
  readonly title: string;
  readonly children: ReactNode;
  readonly gate: "sign-in" | "unauthenticated";
}) {
  return (
    <main
      data-auth-screen={props.gate}
      className="grid min-h-svh place-items-center bg-ds-canvas p-6 text-ds-foreground"
    >
      <div className="w-full max-w-sm min-w-0 space-y-5 rounded-ds-lg border border-ds-line bg-ds-card p-6 shadow-sm">
        <div className="flex items-center gap-2">
          <ArchwayMark />
          <span className="text-sm font-medium text-ds-muted">Archway Reviews</span>
        </div>
        <h1 className="text-xl font-semibold tracking-tight">{props.title}</h1>
        {props.children}
      </div>
    </main>
  );
}

export const STORAGE_BLOCKED_COPY =
  "Browser storage is blocked. Allow site storage or open in a regular window to sign in.";

export function SignInScreen(props: {
  readonly auth: StudioAuth;
  readonly failed?: boolean;
  readonly expired?: boolean;
}) {
  const [framed, setFramed] = useState(false);
  const [pending, setPending] = useState(false);
  const [storageBlocked, setStorageBlocked] = useState(false);
  return (
    <AuthScreen title="Sign in with Archway Console" gate="sign-in">
      <p className="text-sm text-ds-muted">
        {props.expired
          ? "Your session ended. Sign in again to keep working on your store's reviews."
          : "Use your Archway Console account to open your store's Reviews Studio."}
      </p>
      {props.failed ? (
        <p role="alert" data-sign-in-error="" className="text-sm text-ds-danger">
          Sign-in didn't finish. Try again.
        </p>
      ) : null}
      {storageBlocked ? (
        <p role="alert" data-sign-in-storage="" className="text-sm text-ds-danger">
          {STORAGE_BLOCKED_COPY}
        </p>
      ) : null}
      {framed ? (
        <p role="alert" data-sign-in-framed="" className="text-sm text-ds-foreground">
          Sign-in can't run inside another page.{" "}
          <a
            href={typeof window === "undefined" ? "/" : window.location.href}
            target="_blank"
            rel="noopener noreferrer"
            className="font-medium text-ds-accent underline"
          >
            Open Reviews Studio in a new tab
          </a>
          .
        </p>
      ) : null}
      <Button
        variant="primary"
        className="w-full"
        data-sign-in=""
        disabled={pending}
        onClick={() => {
          setPending(true);
          setStorageBlocked(false);
          void props.auth.signIn().then(
            (result) => {
              if (result !== "redirected") setPending(false);
              setFramed(result === "framed");
            },
            (error: unknown) => {
              setPending(false);
              if (error instanceof StorageUnavailableError) setStorageBlocked(true);
              else throw error;
            },
          );
        }}
      >
        <LogIn aria-hidden="true" className="size-4" />
        {pending ? "Opening Archway Console…" : "Sign in with Archway Console"}
      </Button>
    </AuthScreen>
  );
}

export function UnauthenticatedScreen() {
  return (
    <AuthScreen title="You're not signed in" gate="unauthenticated">
      <p className="text-sm text-ds-muted">
        Your session was rejected. Reload to sign in again, or ask an admin to check your Console
        sign-in settings.
      </p>
      <Button
        variant="primary"
        className="w-full"
        data-auth-reload=""
        onClick={() => window.location.reload()}
      >
        Reload
      </Button>
    </AuthScreen>
  );
}

export function StudioApp(props: StudioAppProps) {
  const status = useAuthStatus(props.auth);
  const gate = props.auth ? authGate(props.session, status) : "studio";
  if (gate === "sign-in" && props.auth)
    return (
      <SignInScreen
        auth={props.auth}
        failed={props.signInFailed === true}
        expired={status === "unauthorized"}
      />
    );
  if (gate === "unauthenticated") return <UnauthenticatedScreen />;
  return (
    <AuthContext value={props.auth ?? null}>
      <StudioWorkspace {...props} />
    </AuthContext>
  );
}

/**
 * Local checklist confirmations, keyed by the authenticated tenant id ("sample" in sample mode).
 * With no key yet (live, tenant still verifying or unverified) nothing is read or written. When
 * the key changes the set is re-read for the new key in the same render, so one tenant's
 * confirmations are never shown or saved under another.
 */
function useConfirmations(initialKey: string | null) {
  const [key, setKey] = useState<string | null>(initialKey);
  const [state, setState] = useState<ConfirmationState>(() =>
    syncConfirmations({ key: null, steps: new Set() }, initialKey),
  );
  const current = syncConfirmations(state, key);
  if (current !== state) setState(current);
  const setStepConfirmed = useCallback(
    (step: ManualSetupStep, done: boolean) =>
      setState((prev) => applyConfirmation(prev, key, step, done)),
    [key],
  );
  return { confirmedSteps: current.steps, setStepConfirmed, setConfirmationKey: setKey };
}

/** Sample mode uses "sample"; live mode waits for the authenticated tenant id. */
export function confirmationKey(tenant: TenantBinding): string | null {
  if (tenant.state === "sample") return "sample";
  return tenant.state === "verified" || tenant.state === "mismatch" ? tenant.tenantId : null;
}

/** Feeds the tenant id up to the runtime, holding the last key while setup revalidates. */
export function ConfirmationKeyBridge(props: { readonly onKey: (key: string | null) => void }) {
  const tenant = useTenant();
  const verifying = tenant.state === "verifying";
  const key = confirmationKey(tenant);
  const { onKey } = props;
  useEffect(() => {
    if (!verifying) onKey(key);
  }, [onKey, key, verifying]);
  return null;
}

function StudioWorkspace(props: StudioAppProps) {
  const basePath = props.session.basePath ?? "";
  const [location, setLocation] = useState<StudioLocation>(
    () => props.initialLocation ?? currentLocation(basePath),
  );
  const [revision, setRevision] = useState(0);
  const { confirmedSteps, setStepConfirmed, setConfirmationKey } = useConfirmations(
    props.session.mode === "sample" ? "sample" : null,
  );
  const { notices, notify, dismiss } = useNotices();
  const embedded = props.session.embedded && !props.session.shopifyEmbedded;

  useEffect(() => {
    if (props.initialLocation) return;
    const sync = () => setLocation(currentLocation(basePath));
    window.addEventListener("popstate", sync);
    window.addEventListener("shopify:navigate", sync);
    return () => {
      window.removeEventListener("popstate", sync);
      window.removeEventListener("shopify:navigate", sync);
    };
  }, [props.initialLocation, basePath]);

  const go = useCallback(
    (next: StudioLocation, replace = false) => {
      setLocation(next);
      if (typeof window === "undefined" || props.initialLocation) return;
      const href = studioHref(next.route, {
        tab: next.tab,
        focus: next.focus,
        embedded,
        basePath,
      });
      const params = new URLSearchParams(window.location.search);
      const keep = ["shop", "host", "store_id"].filter((key) => params.has(key));
      const url = new URL(href, window.location.origin);
      for (const key of keep) url.searchParams.set(key, params.get(key) ?? "");
      window.history[replace ? "replaceState" : "pushState"](null, "", url.pathname + url.search);
      if (!replace) window.scrollTo({ top: 0 });
    },
    [embedded, props.initialLocation, basePath],
  );

  const runtime = useMemo<StudioRuntime>(
    () => ({
      client: props.client,
      session: props.session,
      location,
      navigate: (route, options = {}) =>
        go({
          route,
          tab: options.tab ?? null,
          focus: options.focus ?? false,
          embedded: location.embedded,
        }),
      setTab: (tab) => go({ ...location, tab }, true),
      setFocus: (focus) => go({ ...location, focus }),
      notify,
      confirmedSteps,
      setStepConfirmed,
      revision,
      invalidate: () => setRevision((n) => n + 1),
    }),
    [props.client, props.session, location, go, notify, confirmedSteps, setStepConfirmed, revision],
  );

  return (
    <StudioProvider runtime={runtime} {...(props.preload ? { preload: props.preload } : {})}>
      <ConfirmationKeyBridge onKey={setConfirmationKey} />
      <SidebarProvider currentPath={STUDIO_ROUTES[location.route].path}>
        <StudioFrame views={props.views} notices={notices} dismiss={dismiss} />
      </SidebarProvider>
    </StudioProvider>
  );
}
