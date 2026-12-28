import {
  ArchwayMark,
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@archwayai/ui";
import { THEME_STORAGE_KEY } from "@archwayai/ui/persistence";
import { ArrowLeft, LogIn, Moon, Search, Sun } from "lucide-react";
import {
  Suspense,
  type ComponentType,
  type ReactNode,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { ReviewsAdminClient } from "../client.ts";
import {
  addressStoreId,
  extractJwtStoreId,
  isOtherStore,
  planSilentSignIn,
  safeLocalStorage,
  safeSetItem,
  StorageUnavailableError,
  storeIdParam,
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
  validTab,
} from "./routes.ts";
import {
  type Notice,
  RefreshBanner,
  useLinkHandler,
  StudioProvider,
  type StudioRuntime,
  type TenantBinding,
  useNotices,
  useStudio,
  useTenant,
} from "./runtime.tsx";
import { useConsoleFrame } from "./console-frame.ts";
import { ReviewsFrame } from "./ReviewsFrame.tsx";
import type { StudioSession } from "./session.ts";
import {
  type ManualSetupStep,
  applyConfirmation,
  type ConfirmationState,
  syncConfirmations,
  setupProgress,
} from "./setup.ts";
import { importJobStore } from "./views/importing/job.ts";
import {
  isShadowModeActive,
  resolveActiveStoreDisplay,
  resolveOperatorDisplayName,
} from "./shell-chrome.ts";
import { ShellDisplayContext, useShellDisplay } from "./ui.tsx";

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

/**
 * The active store is bound to the authenticated API context, so it is plain text, never a switcher.
 * Live sessions show the store the authenticated setup payload names.
 */
function StoreLabel() {
  const tenant = useTenant();
  const display = useShellDisplay();
  return (
    <span
      data-store-name=""
      data-tenant-state={tenant.state}
      className="truncate text-sm font-medium text-ds-foreground"
    >
      {display.storeName}
    </span>
  );
}

const AuthContext = createContext<StudioAuth | null>(null);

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
                href={studioHref(route, {
                  embedded: true,
                  basePath: session.basePath ?? "",
                  storeId: addressStoreId(),
                })}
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

/** The address Shopify opened this window with. Moving between pages drops its query. */
const openedWith = typeof window === "undefined" ? "" : window.location.search;

/** Back to the Archway app's first page, for a Studio mounted inside that app. Shopify's frame only opens it with the store and host. */
export function allAppsHref(opened: string): string {
  const from = new URLSearchParams(opened);
  const query = new URLSearchParams();
  for (const name of ["shop", "host"]) {
    const value = from.get(name);
    if (value) query.set(name, value);
  }
  return query.size > 0 ? `/?${query}` : "/";
}

function UtilityHeader(props: { readonly onOpenCommands: () => void }) {
  const { session, location, setFocus } = useStudio();
  const display = useShellDisplay();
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
          <>
            {session.shopifyEmbedded && session.basePath ? (
              <a
                href={allAppsHref(openedWith)}
                className="shrink-0 text-sm font-medium text-ds-muted hover:text-ds-foreground"
              >
                ← All apps
              </a>
            ) : null}
            <StoreLabel />
          </>
        )}
      </div>
      <div className="archway-shell__header-right">
        {session.mode === "live" && display.shadowMode ? (
          <Badge tone="warn" data-shadow-badge="" className="shrink-0 whitespace-nowrap">
            <span aria-hidden="true" className="size-1.5 rounded-full bg-ds-warning" />
            <span>Shadow</span>
          </Badge>
        ) : null}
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
  const tenant = useTenant();
  const [commandsOpen, setCommandsOpen] = useState(false);
  const setupData = setup.status === "ready" ? setup.data : null;
  const progress = setupData
    ? setupProgress(setupData, confirmedSteps, session.shopifyApiKey)
    : null;
  const pendingCount = setupData ? setupData.counts.pendingModeration : null;
  const commands = useCommands(progress !== null && !progress.complete);
  const auth = useContext(AuthContext);
  const authStatus = useAuthStatus(auth);
  const [themeMode, toggleTheme] = useThemeMode();
  const signedIn = auth?.oidc != null && authStatus === "signed-in";
  const accessToken = signedIn ? auth.getAccessToken() : null;
  const consoleFrame = useConsoleFrame({
    consoleUrl: session.embedded ? null : session.consoleUrl,
    token: accessToken,
    basePath: session.basePath ?? "",
  });
  const tokenStoreId =
    auth?.getStoreId?.() ??
    extractJwtStoreId(accessToken) ??
    storeIdParam(typeof window === "undefined" ? "" : window.location.search);
  const storeDisplay = resolveActiveStoreDisplay({
    consoleFrame,
    tenant,
    tokenStoreId,
    setupHostKind: setupData?.host.kind ?? null,
  });
  const operatorName = resolveOperatorDisplayName({
    accessToken,
    authOperatorName: auth?.getOperatorName?.() ?? null,
    consoleFrame,
    sessionOperatorName: session.operator.name,
  });
  const shadowMode = isShadowModeActive({
    sessionShadowMode: session.shadowMode,
    consoleFrame,
    storeId: tokenStoreId,
  });
  const shellDisplay = useMemo(
    () => ({ storeName: storeDisplay.name, shadowMode }),
    [storeDisplay.name, shadowMode],
  );

  useEffect(() => {
    if (typeof document !== "undefined") {
      document.title = "Archway Reviews";
    }
  }, []);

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
  const page = (
    <>
      <RefreshBanner />
      <Suspense
        key={location.route}
        fallback={
          <p role="status" className="py-6 text-sm">
            Loading {STUDIO_ROUTES[location.route].label}…
          </p>
        }
      >
        <View />
      </Suspense>
    </>
  );
  const notices = <NoticeRegion notices={props.notices} dismiss={props.dismiss} />;
  const dialog = (
    <CommandDialog open={commandsOpen} onOpenChange={setCommandsOpen} commands={commands} />
  );
  if (!session.embedded)
    return (
      <ShellDisplayContext value={shellDisplay}>
        <ReviewsFrame
          console={consoleFrame}
          host={storeDisplay.host}
          storeName={storeDisplay.name}
          operatorName={operatorName}
          shadowMode={shadowMode}
          progress={progress}
          pendingCount={pendingCount}
          focusBackLabel={location.focus ? FOCUS_BACK[location.route] : undefined}
          onOpenCommands={openCommands}
          accountItems={[
            {
              label: themeMode === "dark" ? "Use light mode" : "Use dark mode",
              onSelect: toggleTheme,
            },
            ...(signedIn ? [{ label: "Sign out", onSelect: () => auth.signOut() }] : []),
          ]}
        >
          {session.mode === "sample" ? (
            <p className="mb-4">
              <ModeBadge session={session} />
            </p>
          ) : null}
          {page}
        </ReviewsFrame>
        {dialog}
        {notices}
      </ShellDisplayContext>
    );
  return (
    <ShellDisplayContext value={shellDisplay}>
      <div
        className="archway-shell"
        data-studio-mode={session.shopifyEmbedded ? "shopify" : "embedded"}
        data-embedded="true"
        data-focus={location.focus ? "true" : undefined}
      >
        <a href="#studio-main" className="archway-shell__skip">
          Skip to main content
        </a>
        <UtilityHeader onOpenCommands={openCommands} />
        <main
          id="studio-main"
          className="archway-shell__content min-w-0"
          data-route={location.route}
        >
          {session.shopifyEmbedded ? <ShopifyNavMenu /> : <EmbeddedNav />}
          {page}
        </main>
        {dialog}
        {notices}
      </div>
    </ShellDisplayContext>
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
  /** Optional calm error copy when the OAuth callback reported an error. */
  readonly signInErrorMessage?: string | null | undefined;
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
      className="grid min-h-svh place-items-center bg-ds-ground p-6 text-ds-foreground"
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
  readonly errorMessage?: string | null | undefined;
  /** Console's stores, when the sign-in is not for the store that the address names. */
  readonly storesUrl?: string | null;
}) {
  const plan = useMemo(() => {
    if (props.auth.planAutoSignIn) {
      return props.auth.planAutoSignIn({ signInFailed: props.failed === true });
    }
    const search = typeof window === "undefined" ? "" : window.location.search;
    return planSilentSignIn({
      search,
      status: props.expired ? "unauthorized" : "signed-out",
      isTopLevel: true,
      hasStorage: true,
      signedOutMarker: false,
      signInFailed: props.failed === true,
      canAutoStart: () => false,
    });
  }, [props.auth, props.failed, props.expired]);

  const shouldAutoStart = typeof window !== "undefined" && plan.action === "auto_sign_in";
  const [autoRedirecting, setAutoRedirecting] = useState(shouldAutoStart);
  const [framed, setFramed] = useState(false);
  const [pending, setPending] = useState(false);
  const [storageBlocked, setStorageBlocked] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const autoStartedRef = useRef(false);

  useEffect(() => {
    if (plan.action !== "auto_sign_in" || autoStartedRef.current) return;
    autoStartedRef.current = true;
    setAutoRedirecting(true);
    const start = props.auth.startAutoSignIn
      ? props.auth.startAutoSignIn(plan.targetKey)
      : props.auth.signIn();
    void start.then(
      (result) => {
        if (result !== "redirected") {
          setAutoRedirecting(false);
          setFramed(result === "framed");
        }
      },
      (error: unknown) => {
        setAutoRedirecting(false);
        if (error instanceof StorageUnavailableError) {
          setStorageBlocked(true);
        } else {
          setLocalError("Console sign-in could not be started. Try again.");
        }
      },
    );
  }, [plan, props.auth]);

  // Back from Console can restore this page as it was, with a sign-in that no longer runs.
  useEffect(() => {
    if (!autoRedirecting) return;
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) window.location.reload();
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, [autoRedirecting]);

  if (autoRedirecting) {
    return (
      <AuthScreen title="Connecting to Archway Console…" gate="sign-in">
        <p
          role="status"
          aria-live="polite"
          data-sign-in-redirecting=""
          className="text-sm text-ds-muted"
        >
          Signing you in with your Archway Console session.
        </p>
      </AuthScreen>
    );
  }

  const reason = plan.action === "manual_sign_in" ? plan.reason : null;
  const isSignedOut = reason === "signed_out";
  const errorText =
    localError ??
    props.errorMessage ??
    (plan.action === "manual_sign_in" ? plan.message : null) ??
    (props.failed ? "Sign-in didn't finish. Try again." : null);

  return (
    <AuthScreen
      title={isSignedOut ? "You're signed out" : "Sign in with Archway Console"}
      gate="sign-in"
    >
      <p data-sign-in-reason={reason ?? undefined} className="text-sm text-ds-muted">
        {props.expired || reason === "expired"
          ? "Your session ended. Sign in again to keep working on your store's reviews."
          : isSignedOut
            ? "Sign in with Archway Console whenever you're ready to reopen your store's reviews."
            : "Use your Archway Console account to open your store's Reviews Studio."}
      </p>
      {errorText ? (
        <p role="alert" data-sign-in-error="" className="text-sm text-ds-danger">
          {errorText}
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
          setLocalError(null);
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
      {props.storesUrl ? (
        <p className="text-center text-sm">
          <a href={props.storesUrl} className="font-medium text-ds-accent underline">
            Choose another store
          </a>
        </p>
      ) : null}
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
  const activeStoreId =
    gate === "studio" && props.auth?.oidc
      ? (props.auth.getStoreId?.() ?? extractJwtStoreId(props.auth.getAccessToken()))
      : null;
  const requestedStoreId = addressStoreId();
  // Until Console has answered for the named store nothing of the other one shows, or a person
  // works in the wrong store.
  const otherStore =
    gate === "studio" &&
    props.auth?.oidc != null &&
    isOtherStore(props.auth.oidc, requestedStoreId, activeStoreId);

  if ((gate === "sign-in" || otherStore) && props.auth)
    return (
      <SignInScreen
        auth={props.auth}
        storesUrl={
          otherStore && props.auth.oidc?.resource
            ? new URL("/stores", props.auth.oidc.issuer).href
            : null
        }
        failed={props.signInFailed === true}
        expired={status === "unauthorized"}
        errorMessage={props.signInErrorMessage}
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
  const { client } = props;
  useEffect(() => () => importJobStore(client).stop(), [client]);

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
        reviewId: next.reviewId,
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
          tab: validTab(route, options.tab),
          focus: options.focus ?? false,
          embedded: location.embedded,
        }),
      setTab: (tab) => go({ ...location, tab, reviewId: undefined }, true),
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
      <StudioFrame views={props.views} notices={notices} dismiss={dismiss} />
    </StudioProvider>
  );
}
