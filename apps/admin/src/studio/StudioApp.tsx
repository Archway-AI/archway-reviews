import { ReviewsHeader } from "./views/reviews/ReviewsHeader.tsx";
import { ArchwayMark } from "@archwayai/ui/brand";
import { productLabel } from "./views/reviews/product.ts";
import { createDraftGuard, DraftNavigation, useLeaveDraft } from "./DraftGuard.tsx";
import { FrameSearchControl } from "@archwayai/ui/frame";
import {
  Card,
  CardHeader,
  CardTitle,
  CardContent,
  Toast,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@archwayai/ui";
import { THEME_STORAGE_KEY } from "@archwayai/ui/persistence";
import {
  ArrowLeft,
  Moon,
  Search,
  Sun,
  Star,
  Check,
  Mail,
  Package,
  MessageCircle,
  Reply,
  LayoutGrid,
  Upload,
  Settings,
  ListChecks,
  ArrowUpRight,
} from "lucide-react";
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
  needsStoreChoice,
  planSilentSignIn,
  safeLocalStorage,
  safeGetItem,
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
  moderationCommandLabel,
  applyConfirmation,
  type ConfirmationState,
  syncConfirmations,
  setupProgress,
} from "./setup.ts";
import { importJobStore } from "./views/importing/job.ts";
import {
  findMatchedConsoleStore,
  isShadowModeActive,
  resolveActiveStoreDisplay,
  resolveOperatorDisplayName,
  resolveOperatorEmail,
} from "./shell-chrome.ts";
import { useDialogFocus, ShadowModeBanner, ShellDisplayContext, useShellDisplay } from "./ui.tsx";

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

type ThemeMode = "light" | "dark" | "auto";
function useThemeMode() {
  const [value, setMode] = useState<ThemeMode>(() => {
    const saved = safeGetItem(safeLocalStorage(), THEME_STORAGE_KEY);
    return saved === "light" || saved === "dark" ? saved : "auto";
  });
  useEffect(() => {
    const media = window.matchMedia?.("(prefers-color-scheme: dark)");
    const apply = () =>
      document.documentElement.setAttribute(
        "data-ds-mode",
        value === "auto" ? (media?.matches ? "dark" : "light") : value,
      );
    apply();
    if (value !== "auto") return;
    media?.addEventListener?.("change", apply);
    return () => media?.removeEventListener?.("change", apply);
  }, [value]);
  return {
    value,
    onChange: (next: ThemeMode) => {
      safeSetItem(safeLocalStorage(), THEME_STORAGE_KEY, next);
      setMode(next);
    },
  };
}

function ThemeToggle() {
  const theme = useThemeMode();
  const dark =
    theme.value === "dark" ||
    (theme.value === "auto" &&
      typeof document !== "undefined" &&
      document.documentElement.getAttribute("data-ds-mode") === "dark");
  const label = dark ? "Switch to light mode" : "Switch to dark mode";
  return (
    <Button
      size="sm"
      variant="ghost"
      aria-label={label}
      title={label}
      onClick={() => theme.onChange(dark ? "light" : "dark")}
    >
      {dark ? (
        <Sun aria-hidden="true" className="size-4" />
      ) : (
        <Moon aria-hidden="true" className="size-4" />
      )}
    </Button>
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
  readonly detail?: string;
  readonly icon?: React.ReactNode;
  readonly id: string;
  readonly label: string;
  readonly group: "Sections" | "Actions" | "Reviews" | "Products" | "Questions";
  readonly run: () => void;
}

function useCommands(setupIncomplete: boolean): readonly Command[] {
  const { navigate, session } = useStudio();
  const { consoleUrl } = session;
  const leave = useLeaveDraft();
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
        icon: <Check size={16} />,
        label: "Moderate pending reviews",
        group: "Actions",
        run: () => navigate("reviews", { tab: "queue" }),
      },
      {
        id: "act:request",
        icon: <Mail size={16} />,
        label: "Request reviews",
        group: "Actions",
        run: () => navigate("collect"),
      },
      {
        id: "act:reply",
        icon: <Reply size={16} />,
        label: "Reply to a published review",
        group: "Actions",
        run: () => navigate("reviews", { tab: "published" }),
      },
      {
        id: "act:widgets",
        icon: <LayoutGrid size={16} />,
        label: "Edit widgets in focus mode",
        group: "Actions",
        run: () => {
          navigate("widgets", { focus: true });
        },
      },
      {
        id: "act:import",
        icon: <Upload size={16} />,
        label: "Import reviews from another app",
        group: "Actions",
        run: () => navigate("catalog", { tab: "importers" }),
      },
      {
        id: "act:config",
        icon: <Settings size={16} />,
        label: "Edit advanced config",
        group: "Actions",
        run: () => navigate("settings", { tab: "config" }),
      },
      ...(setupIncomplete
        ? [
            {
              id: "act:setup",
              icon: <ListChecks size={16} />,
              label: "Finish setup",
              group: "Actions" as const,
              run: () => navigate("settings", { tab: "setup" }),
            },
          ]
        : []),
      ...(consoleUrl
        ? [
            {
              id: "act:console",
              icon: <ArrowUpRight size={16} />,
              label: "Return to Archway Console",
              group: "Actions" as const,
              run: () => leave(() => window.location.assign(consoleUrl)),
            },
          ]
        : []),
    ];
    return [...sections, ...actions];
  }, [navigate, consoleUrl, setupIncomplete, leave]);
}

const QUESTION_SEARCH_LIMIT = 50;
const SEARCH_RESULT_LIMIT = 5;
const SEARCH_LENGTH_LIMIT = 120;
const SEARCH_SCOPE = `Enter 1–${SEARCH_LENGTH_LIMIT} characters for up to ${SEARCH_RESULT_LIMIT} matches each in decided reviews, products and the latest ${QUESTION_SEARCH_LIMIT} questions (text or author).`;

async function searchRecords(
  client: ReviewsAdminClient,
  navigate: ReturnType<typeof useStudio>["navigate"],
  needle: string,
  questionsPage: { current: ReturnType<typeof client.listQaQueue> | null },
) {
  const [reviews, products, questions] = await Promise.allSettled([
    client.listDecidedReviews({ search: needle, limit: SEARCH_RESULT_LIMIT }),
    client.listProducts({ search: needle, limit: SEARCH_RESULT_LIMIT }),
    (questionsPage.current ??= client.listQaQueue({ state: "all", limit: QUESTION_SEARCH_LIMIT })),
  ]);

  if (questions.status === "rejected") questionsPage.current = null;
  const rows: Command[] = [];
  if (reviews.status === "fulfilled")
    for (const r of reviews.value.items)
      rows.push({
        id: "review-" + r.id,
        label: r.title || r.body,
        icon: <Star size={16} />,
        detail: [
          r.authorDisplayName ?? "Anonymous",
          r.rating === 1 ? "1 star" : r.rating + " stars",
          productLabel(r.productId, r.productName),
        ].join(", "),
        group: "Reviews",
        run: () =>
          navigate("reviews", {
            tab: "published",
            target: { kind: "review", id: r.id, query: needle },
          }),
      });
  if (products.status === "fulfilled")
    for (const p of products.value)
      rows.push({
        id: "product-" + p.productId,
        label:
          p.name &&
          products.value.some((other) => other.name === p.name && other.productId !== p.productId)
            ? p.name + " · " + p.productId
            : productLabel(p.productId, p.name),
        group: "Products",
        icon: <Package size={16} />,
        detail: p.reviewCount === 1 ? "1 review" : p.reviewCount + " reviews",
        run: () =>
          navigate("reviews", {
            tab: "published",
            target: { kind: "product", id: p.productId, name: p.name },
          }),
      });
  if (questions.status === "fulfilled")
    for (const q of questions.value
      .filter((question) =>
        [question.body, question.authorDisplayName].some((v) => v?.toLowerCase().includes(needle)),
      )
      .slice(0, SEARCH_RESULT_LIMIT))
      rows.push({
        id: "question-" + q.id,
        label: q.body,
        group: "Questions",
        icon: <MessageCircle size={16} />,
        detail: q.authorDisplayName ?? "Anonymous",
        run: () => navigate("reviews", { tab: "qa", target: { kind: "question", id: q.id } }),
      });
  return { rows, failed: [reviews, products, questions].some((r) => r.status === "rejected") };
}
export function CommandDialog(props: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly commands: readonly Command[];
}) {
  const focus = useDialogFocus();
  const selectedCommand = useRef<Command | undefined>(undefined);
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const needle = query.trim().toLowerCase();
  const tooLong = needle.length > SEARCH_LENGTH_LIMIT;
  const { client, navigate } = useStudio();
  // Only questions need a local text match. Reuse one page per open dialog.
  const questionsPage = useRef<ReturnType<typeof client.listQaQueue> | null>(null);
  useEffect(() => {
    questionsPage.current = null;
  }, [client, props.open]);
  const [results, setResults] = useState<{
    query: string;
    rows: Command[];
    failed: boolean;
  } | null>(null);
  useEffect(() => {
    if (!props.open || !needle || tooLong) return;
    let live = true;
    const timer = setTimeout(async () => {
      const { rows, failed } = await searchRecords(client, navigate, needle, questionsPage);
      if (!live) return;
      setResults({
        query: needle,
        rows,
        failed,
      });
    }, 250);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [needle, tooLong, props.open, client, navigate]);
  const found = needle && results?.query === needle ? results : null;
  const pages = needle
    ? props.commands.filter((c) => c.label.toLowerCase().includes(needle))
    : props.commands;
  const matches = [...pages, ...(found?.rows ?? [])];
  const active = matches[cursor]?.id;
  useEffect(() => {
    if (active) document.getElementById("cmd-" + active)?.scrollIntoView?.({ block: "nearest" });
  }, [active]);
  const close = (command?: Command) => {
    selectedCommand.current = command;
    props.onOpenChange(false);
    setResults(null);
    setQuery("");
    setCursor(0);
  };
  return (
    <Dialog open={props.open} onOpenChange={(open) => (open ? props.onOpenChange(true) : close())}>
      <DialogContent
        onOpenAutoFocus={focus.onOpenAutoFocus}
        onCloseAutoFocus={(event) => {
          // Release the dialog focus trap before a record takes focus.
          focus.onCloseAutoFocus(event);
          const selected = selectedCommand.current;
          selectedCommand.current = undefined;
          selected?.run();
        }}
        className="w-[calc(100vw-2rem)] max-w-2xl p-0 sm:!top-[10vh] sm:!translate-y-0"
      >
        <DialogTitle className="px-4 pt-4 text-base font-semibold">Search Reviews</DialogTitle>
        <DialogDescription className="sr-only">
          Search sections and actions, then press Enter.
        </DialogDescription>
        <div className="flex items-center gap-2 border-b border-ds-line px-3 py-2.5">
          <Search aria-hidden="true" className="size-4 shrink-0 text-ds-muted" />
          <input
            role="combobox"
            aria-expanded="true"
            aria-controls="studio-command-list"
            aria-activedescendant={matches[cursor] ? `cmd-${matches[cursor].id}` : undefined}
            aria-label="Search Reviews"
            maxLength={SEARCH_LENGTH_LIMIT}
            placeholder="Search reviews, products, questions and pages"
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
          className="max-h-[60dvh] overflow-y-auto p-1.5"
        >
          {matches.length === 0 ? (
            <li className="px-3 py-6 text-center text-sm text-ds-muted">
              {tooLong
                ? "Search text is too long. Try a shorter term."
                : needle && !found
                  ? "Searching…"
                  : "No matches."}
            </li>
          ) : (
            matches.map((command, index) => (
              <li
                key={command.id}
                id={`cmd-${command.id}`}
                role="option"
                aria-selected={index === cursor}
                className={`flex cursor-pointer flex-col gap-0.5 rounded-ds-sm px-3 py-2 text-sm ${index === cursor ? "bg-ds-hover text-ds-foreground" : "text-ds-muted"}`}
                onMouseEnter={() => setCursor(index)}
                onClick={() => close(command)}
              >
                <span className="min-w-0 truncate">{command.label}</span>
                <span className="shrink-0 text-xs text-ds-dim">{command.group}</span>
              </li>
            ))
          )}
        </ul>
        <div className="flex gap-4 border-t border-ds-line px-4 py-2 text-xs text-ds-muted">
          <span>↑ ↓ Move</span>
          <span>Enter Open</span>
          <span>Esc Close</span>
        </div>
        {needle ? (
          <p role="status" className="border-t border-ds-line px-4 py-2 text-xs text-ds-muted">
            {found?.failed ? "Some records could not be loaded." : SEARCH_SCOPE}
          </p>
        ) : null}
      </DialogContent>
    </Dialog>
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
        {(session.shopifyEmbedded
          ? [...PRIMARY_ROUTE_IDS.filter((r) => r !== "analytics"), "settings" as const]
          : [...PRIMARY_ROUTE_IDS, ...UTILITY_ROUTE_IDS]
        ).map((route) => {
          const active = location.route === route;
          return (
            <li key={route}>
              <a
                href={studioHref(route, {
                  embedded: true,
                  ...(session.shopifyEmbedded && route === "catalog" ? { tab: "syndication" } : {}),
                  basePath: session.basePath ?? "",
                  storeId: addressStoreId(),
                })}
                aria-current={active ? "page" : undefined}
                onClick={onClick(
                  route,
                  session.shopifyEmbedded && route === "catalog" ? { tab: "syndication" } : {},
                )}
                className={`block rounded-ds-sm px-2.5 py-1.5 text-sm whitespace-nowrap ${active ? "bg-ds-selected font-medium text-ds-foreground" : "text-ds-muted hover:bg-ds-hover hover:text-ds-foreground"}`}
              >
                {session.shopifyEmbedded && route === "catalog"
                  ? "Shared reviews"
                  : STUDIO_ROUTES[route].label}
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
        <FrameSearchControl
          appName="Reviews"
          search={{ label: "Search Reviews", shortcut: "⌘K", onOpen: props.onOpenCommands }}
        />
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
      className="pointer-events-none fixed bottom-5 left-1/2 z-50 flex w-[min(24rem,94vw)] -translate-x-1/2 flex-col items-center gap-2"
    >
      {notices.map((notice) => (
        <Toast
          key={notice.id}
          role={notice.tone === "err" ? "alert" : "status"}
          tone={notice.tone}
          title={notice.title}
          description={notice.description}
          {...(notice.tone === "ink" ? {} : { onDismiss: () => dismiss(notice.id) })}
          className="pointer-events-auto w-full min-w-0 [overflow-wrap:anywhere]"
        />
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
  const commands = useCommands(progress !== null && !progress.complete);
  const auth = useContext(AuthContext);
  const authStatus = useAuthStatus(auth);
  const leave = useLeaveDraft();
  const theme = useThemeMode();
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
  const missingStore =
    signedIn &&
    !session.embedded &&
    !!tokenStoreId?.trim() &&
    typeof consoleFrame === "object" &&
    !findMatchedConsoleStore(consoleFrame, tokenStoreId);
  const storeName =
    missingStore && tenant.state !== "verified" ? "Store unconfirmed" : storeDisplay.name;
  const shellDisplay = useMemo(() => ({ storeName, shadowMode }), [storeName, shadowMode]);
  const consoleReturn = commands.find((command) => command.id === "act:console");

  useEffect(() => {
    if (typeof document !== "undefined") {
      document.title = "Archway Reviews";
    }
  }, []);

  const { client, navigate } = useStudio();
  const search = useCallback(
    async (query: string, signal: AbortSignal) => {
      // Keep the store-wide count out of query matching, especially for numeric searches.
      const resultLabel = (command: Command) =>
        command.id === "act:queue" ? moderationCommandLabel(command.label, setup) : command.label;
      const needle = query.trim().toLowerCase();
      const matches = commands.filter((c) =>
        needle ? c.label.toLowerCase().includes(needle) : c.group === "Actions",
      );
      if (needle && needle.length <= SEARCH_LENGTH_LIMIT) {
        const { rows, failed } = await searchRecords(client, navigate, needle, { current: null });
        if (signal.aborted) return [];
        if (failed && !rows.length && !matches.length) throw Error("Search failed");
        matches.push(...rows);
        if (rows.length)
          matches.push(...commands.filter((c) => c.group === "Actions" && !matches.includes(c)));
        return matches.map((c, index) => ({
          id: c.id,
          label: resultLabel(c),
          group: c.group,
          icon: c.icon ?? <Search size={16} />,
          detail: c.detail,
          onSelect: c.run,
          ...(failed && index === 0
            ? {
                detail: [c.detail, "Some records could not be loaded."].filter(Boolean).join(" · "),
              }
            : {}),
        }));
      }
      return matches.map((c) => ({
        id: c.id,
        label: resultLabel(c),
        group: c.group,
        icon: c.icon,
        onSelect: c.run,
      }));
    },
    [client, navigate, commands, setup],
  );
  const View = props.views[location.route];
  const openCommands = useCallback(() => setCommandsOpen(true), []);
  const page = (
    <>
      {missingStore && (
        <div
          role="status"
          className="mb-4 flex min-w-0 flex-wrap items-center justify-between gap-3 rounded-ds-md border border-ds-line bg-ds-card p-3 text-sm"
        >
          <p>This store isn’t listed in the Console menu. Check the store before making changes.</p>
          {consoleReturn && (
            <Button size="sm" variant="secondary" onClick={consoleReturn.run}>
              Open Console
            </Button>
          )}
        </div>
      )}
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
          storeName={storeName}
          operatorName={operatorName}
          shadowMode={shadowMode}
          focusBackLabel={
            location.focus && location.route !== "widgets" ? FOCUS_BACK[location.route] : undefined
          }
          theme={theme}
          email={resolveOperatorEmail(accessToken, consoleFrame)}
          search={{
            label: "Search Reviews",
            shortcut: "⌘K",
            groups: [{ heading: `Actions and search. ${SEARCH_SCOPE}`, onSearchApp: search }],
          }}
          accountItems={
            signedIn ? [{ label: "Sign out", onSelect: () => leave(() => auth.signOut()) }] : []
          }
        >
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
          {session.shopifyEmbedded ? <ShopifyNavMenu /> : null}
          <ShadowModeBanner />
          {session.shopifyEmbedded && location.route === "reviews" && location.tab !== "qa" ? (
            <div className="px-6 pt-5 pb-2">
              <ReviewsHeader />
            </div>
          ) : null}
          <EmbeddedNav />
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
  readonly centered?: boolean;
  readonly title: string;
  readonly children: ReactNode;
  readonly gate: "sign-in" | "unauthenticated" | "choose-store";
}) {
  return (
    <main className="grid min-h-dvh place-items-center bg-ds-background p-5 text-ds-foreground">
      {props.centered ? (
        <section
          data-auth-screen={props.gate}
          className="mx-auto grid w-full max-w-[400px] justify-items-center gap-4 text-center [&_button]:w-full [&_p:empty]:hidden"
        >
          <div className="grid size-10 place-items-center rounded-ds-md bg-ds-foreground text-ds-background">
            <ArchwayMark size={28} title="Archway" />
          </div>
          <h1 className="text-2xl font-semibold tracking-tight">{props.title}</h1>
          {props.children}
        </section>
      ) : (
        <Card data-auth-screen={props.gate} className="mx-auto w-full max-w-md">
          <CardHeader>
            <CardTitle>{props.title}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid size-10 place-items-center rounded-ds-md bg-black text-white">
              <ArchwayMark size={28} title="Archway" />
            </div>
            {props.children}
          </CardContent>
        </Card>
      )}
    </main>
  );
}

export const STORAGE_BLOCKED_COPY = "Allow browser storage for Reviews and try again.";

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
  const manualActions = useRef<HTMLDivElement>(null);
  const restoreFocus = useRef(false);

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
    if (!autoRedirecting && !pending) return;
    const onPageShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      // Reload only automatic entry. A person who went back can choose whether to try again.
      if (autoRedirecting) window.location.reload();
      else {
        setPending(false);
        setStorageBlocked(false);
        setLocalError(null);
        setFramed(false);
      }
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, [autoRedirecting, pending]);

  useEffect(() => {
    if (pending || !restoreFocus.current) return;
    restoreFocus.current = false;
    if (document.activeElement === document.body) {
      manualActions.current?.querySelector("button")?.focus({ preventScroll: true });
    }
  }, [pending]);

  // Automatic entry needs no action. Keep the previous store and sign-in controls off screen.
  if (autoRedirecting) {
    return (
      <main className="grid min-h-dvh place-items-center bg-ds-background p-5">
        <p role="status" data-sign-in-redirecting="" className="text-sm text-ds-muted">
          Opening Reviews…
        </p>
      </main>
    );
  }

  const reason = plan.action === "manual_sign_in" ? plan.reason : null;
  const isSignedOut = reason === "signed_out";
  const errorText =
    props.errorMessage ??
    (plan.action === "manual_sign_in" ? plan.message : null) ??
    (props.failed ? "Sign-in didn't finish. Try again." : null);

  const keepReason = !localError || reason === "store_refused" || !!props.storesUrl;
  const centered = !errorText && !localError && !storageBlocked && !framed && !props.storesUrl;

  return (
    <AuthScreen
      centered={centered}
      title={
        props.expired || reason === "expired"
          ? "Your session ended"
          : isSignedOut
            ? "You're signed out"
            : "Sign in to Reviews"
      }
      gate="sign-in"
    >
      <p data-sign-in-reason={reason ?? undefined} className="text-sm text-ds-muted">
        {props.expired || reason === "expired"
          ? "Sign in again to keep working on your store."
          : null}
      </p>
      {errorText && keepReason ? (
        <p role="alert" data-sign-in-error="" className="text-sm text-ds-danger">
          {errorText}
        </p>
      ) : null}
      {localError ? (
        <p
          role="alert"
          data-sign-in-start-error=""
          className="text-sm text-ds-danger aria-hidden:invisible"
          aria-hidden={pending || undefined}
        >
          {localError}
        </p>
      ) : null}
      {storageBlocked ? (
        <p
          role="alert"
          data-sign-in-storage=""
          aria-hidden={pending || undefined}
          className="text-[13px] leading-[18px] text-ds-muted aria-hidden:invisible"
        >
          {STORAGE_BLOCKED_COPY}
        </p>
      ) : null}
      {framed ? (
        <p role="alert" data-sign-in-framed="" className="text-sm text-ds-foreground">
          Sign-in can't run inside another page.{" "}
          <a
            href={pending ? undefined : typeof window === "undefined" ? "/" : window.location.href}
            aria-disabled={pending || undefined}
            target="_blank"
            rel="noopener noreferrer"
            className="font-medium text-ds-accent underline aria-disabled:no-underline aria-disabled:opacity-50"
          >
            Open Reviews Studio in a new tab
          </a>
          .
        </p>
      ) : null}
      <div
        ref={manualActions}
        className={centered ? "w-full" : "grid gap-2 border-t border-ds-line pt-3"}
      >
        <span className="sr-only" role="status" data-sign-in-redirecting={pending ? "" : undefined}>
          {pending ? "Opening Archway Console… Use your Console account to open Reviews." : null}
        </span>
        <Button
          variant={centered && !props.expired && reason !== "expired" ? "secondary" : "primary"}
          data-sign-in={pending ? undefined : ""}
          disabled={pending}
          className="min-h-11 sm:min-h-10"
          onClick={() => {
            restoreFocus.current = true;
            setPending(true);
            void props.auth.signIn().then(
              (result) => {
                if (result === "redirected") return;
                setPending(false);
                setStorageBlocked(false);
                setFramed(result === "framed");
                setLocalError(result === "unavailable" ? "Console sign-in is unavailable." : null);
              },
              (error: unknown) => {
                setPending(false);
                setFramed(false);
                const blocked = error instanceof StorageUnavailableError;
                setStorageBlocked(blocked);
                setLocalError(blocked ? null : "Console sign-in could not be started. Try again.");
              },
            );
          }}
        >
          {pending
            ? "Opening Archway Console…"
            : props.expired || reason === "expired"
              ? "Sign in"
              : "Continue with Archway"}
        </Button>
        {props.storesUrl ? (
          <p className="text-center text-[13px] leading-[18px]">
            <a
              href={pending ? undefined : props.storesUrl}
              aria-disabled={pending || undefined}
              className="inline-flex min-h-11 items-center font-medium text-ds-muted aria-disabled:opacity-50 sm:min-h-10"
            >
              Choose another store
            </a>
          </p>
        ) : null}
      </div>
    </AuthScreen>
  );
}

export function UnauthenticatedScreen() {
  return (
    <AuthScreen title="You're not signed in" gate="unauthenticated">
      <p className="text-[13px] leading-[18px] text-ds-muted">
        Reload or ask an admin to check your access.
      </p>
      <div className="border-t border-ds-line pt-3">
        <Button variant="primary" data-auth-reload="" onClick={() => window.location.reload()}>
          Reload
        </Button>
      </div>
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
  if (
    gate === "studio" &&
    props.auth?.oidc?.resource &&
    typeof window !== "undefined" &&
    needsStoreChoice(window.location.search)
  ) {
    return (
      <AuthScreen centered title="Choose a store" gate="choose-store">
        <p className="text-sm text-ds-muted">
          This link doesn’t specify a store. Choose one in Console to open its reviews.
        </p>
        <a className="font-medium underline" href={new URL("/stores", props.auth.oidc.issuer).href}>
          Choose a store in Console
        </a>
      </AuthScreen>
    );
  }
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

  const [guard] = useState(createDraftGuard);
  const commitLocation = useCallback(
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

  const go = useCallback(
    (next: StudioLocation, replace = false) => {
      guard.requestLeave(() => commitLocation(next, replace));
    },
    [commitLocation, guard],
  );
  const follow = (href: string) => {
    const url = new URL(href, window.location.href);
    const root = basePath.replace(/\/$/, "");
    if (
      Object.values(STUDIO_ROUTES).some((route) => root + route.path === url.pathname) ||
      url.pathname === root
    ) {
      commitLocation(resolveStudioLocation(url.pathname, url.search, url.hash, basePath));
    } else window.location.assign(href);
  };
  const runtime = useMemo<StudioRuntime>(
    () => ({
      client: props.client,
      session: props.session,
      location,
      navigate: (route, options = {}) =>
        go({
          route,
          tab: validTab(route, options.tab),
          ...(options.target ? { target: options.target } : {}),
          focus: options.focus ?? false,
          embedded: location.embedded,
        }),
      setTab: (tab) =>
        go(
          { route: location.route, focus: location.focus, embedded: location.embedded, tab },
          true,
        ),
      setFocus: (focus) => commitLocation({ ...location, focus }),
      notify,
      confirmedSteps,
      setStepConfirmed,
      revision,
      invalidate: () => setRevision((n) => n + 1),
    }),
    [
      props.client,
      props.session,
      location,
      go,
      commitLocation,
      notify,
      confirmedSteps,
      setStepConfirmed,
      revision,
    ],
  );

  return (
    <StudioProvider runtime={runtime} {...(props.preload ? { preload: props.preload } : {})}>
      <ConfirmationKeyBridge onKey={setConfirmationKey} />
      <DraftNavigation.Provider value={{ guard, follow }}>
        <StudioFrame views={props.views} notices={notices} dismiss={dismiss} />
      </DraftNavigation.Provider>
    </StudioProvider>
  );
}
