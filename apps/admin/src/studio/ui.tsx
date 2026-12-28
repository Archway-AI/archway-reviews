import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  EmptyState,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@archwayai/ui";
import { Star } from "lucide-react";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useId,
  useMemo,
  useState,
} from "react";
import { STUDIO_ROUTES, activeTab, type StudioRouteId } from "./routes.ts";
import {
  canMutate,
  describeError,
  type Resource,
  tenantBlock,
  useStudio,
  useTenant,
} from "./runtime.tsx";
import { formatCount, SHADOW_MODE_DESCRIPTION } from "./shell-chrome.ts";

export const SAMPLE_MODE_COPY =
  "Sample mode. Changes stay in this preview and never reach customers.";

export interface ShellDisplayState {
  readonly storeName: string;
  readonly shadowMode: boolean;
}

export const ShellDisplayContext = createContext<ShellDisplayState | null>(null);

export function useShellDisplay(): ShellDisplayState {
  const display = useContext(ShellDisplayContext);
  const { session } = useStudio();
  const tenant = useTenant();
  return (
    display ?? {
      storeName: tenant.store.name,
      shadowMode: session.mode === "live" && session.shadowMode === true,
    }
  );
}

export function ShadowModeBanner(props: { readonly active?: boolean | undefined }) {
  const { session } = useStudio();
  const shellDisplay = useShellDisplay();
  const active = props.active ?? shellDisplay.shadowMode;
  if (session.mode !== "live" || !active) return null;
  return (
    <div
      role="status"
      aria-label="Shadow mode"
      data-shadow-banner=""
      className="mb-4 flex min-w-0 flex-wrap items-center gap-2.5 rounded-ds-md border border-ds-line bg-ds-subtle px-3.5 py-2 text-xs [overflow-wrap:anywhere]"
    >
      <Badge tone="warn" data-shadow-badge="" className="shrink-0 whitespace-nowrap">
        <span aria-hidden="true" className="size-1.5 rounded-full bg-ds-warning" />
        <span>Shadow</span>
      </Badge>
      <span className="text-ds-muted">{SHADOW_MODE_DESCRIPTION}</span>
    </div>
  );
}

export function SampleModeBanner() {
  const { session } = useStudio();
  if (session.mode !== "sample") return null;
  return (
    <div
      role="note"
      data-sample-banner=""
      className="min-w-0 rounded-ds-md border border-ds-line bg-ds-accent-soft px-4 py-3 text-sm text-ds-foreground [overflow-wrap:anywhere]"
    >
      {SAMPLE_MODE_COPY}
    </div>
  );
}

/** True inside Console's frame, which draws the page's h1 and pads the page. */
export const InFrame = createContext(false);

export function PageHeader(props: {
  readonly title: string;
  readonly description?: string;
  readonly actions?: ReactNode;
}) {
  const inFrame = useContext(InFrame);
  if (inFrame && !props.description && !props.actions) return null;
  return (
    <div className="flex min-w-0 flex-wrap items-end justify-between gap-3">
      <div className="min-w-0">
        {inFrame ? null : (
          <h1 className="text-xl font-semibold tracking-tight text-ds-foreground">{props.title}</h1>
        )}
        {props.description ? (
          <p className="mt-1 text-sm text-ds-muted [overflow-wrap:anywhere]">{props.description}</p>
        ) : null}
      </div>
      {props.actions ? <div className="flex flex-wrap gap-2">{props.actions}</div> : null}
    </div>
  );
}

/** The pages that say when something happened. */
const TIMED_ROUTES: ReadonlySet<StudioRouteId> = new Set([
  "reviews",
  "collect",
  "catalog",
  "activity",
  "settings",
]);

/** Page body wrapper. Lists, tables and reports are `wide` and use the full page. Forms stay narrower. */
export function Page(props: { readonly children: ReactNode; readonly wide?: boolean }) {
  // Inside Shopify there is no menu to line up with, so the page stays centered.
  const position = useContext(InFrame) ? "" : "mx-auto p-4 sm:p-6";
  const { session, location } = useStudio();
  return (
    <div
      className={`min-w-0 space-y-6 ${position} ${props.wide ? "max-w-none" : "max-w-6xl"} [overflow-wrap:anywhere]`}
    >
      {props.children}
      {session.timezone === null && TIMED_ROUTES.has(location.route) ? (
        <p className="text-xs text-ds-muted">Times are shown in your time zone.</p>
      ) : null}
    </div>
  );
}

/**
 * In-page tabs bound to the `?tab=` query, so each tab is a shareable deep link. A tab with a
 * known count in `tabCounts` shows it as a pill; an unknown count shows nothing.
 */
export function RouteTabs(props: {
  readonly panels: Readonly<Record<string, ReactNode>>;
  readonly tabCounts?: Readonly<Record<string, number | null | undefined>> | undefined;
}) {
  const { location, setTab } = useStudio();
  const route = STUDIO_ROUTES[location.route];
  const current = location.tab ?? activeTab(location) ?? "";
  return (
    <Tabs value={current} onValueChange={setTab} className="min-w-0">
      <div className="-mx-1 overflow-x-auto px-1 pb-1">
        <TabsList aria-label={`${route.label} sections`} className="w-max min-w-full sm:min-w-0">
          {route.tabs.map((tab) => {
            const count = props.tabCounts?.[tab.id];
            return (
              <TabsTrigger key={tab.id} value={tab.id} data-tab={tab.id}>
                <span>{tab.label}</span>
                {typeof count === "number" && Number.isFinite(count) ? (
                  <span
                    data-tab-count={tab.id}
                    className="ml-1.5 rounded-full bg-ds-subtle px-1.5 py-0.5 font-sans text-xs font-medium tabular-nums text-ds-muted"
                  >
                    {formatCount(count)}
                  </span>
                ) : null}
              </TabsTrigger>
            );
          })}
        </TabsList>
      </div>
      {route.tabs.map((tab) => (
        <TabsContent key={tab.id} value={tab.id} className="mt-4 min-w-0 space-y-6">
          {props.panels[tab.id] ?? null}
        </TabsContent>
      ))}
    </Tabs>
  );
}

/** Renders a resource's three states. Errors get plain copy and a retry. */
export function ResourceView<T>(props: {
  readonly resource: Resource<T> & { readonly reload: () => void };
  readonly label: string;
  readonly children: (data: T) => ReactNode;
}) {
  const { resource } = props;
  if (resource.status === "ready") return <>{props.children(resource.data)}</>;
  if (resource.status === "loading")
    return (
      <div
        role="status"
        aria-live="polite"
        className="min-w-0 rounded-ds-md border border-ds-line bg-ds-card p-6 text-sm text-ds-muted"
      >
        Loading {props.label}…
      </div>
    );
  const copy = describeError(resource.error);
  return (
    <div
      role="alert"
      className="min-w-0 rounded-ds-md border border-ds-line bg-ds-card p-6 text-sm"
    >
      <p className="font-medium text-ds-foreground">{copy.title}</p>
      <p className="mt-1 text-ds-muted">{copy.description}</p>
      <Button className="mt-3" size="sm" variant="secondary" onClick={resource.reload}>
        Try again
      </Button>
    </div>
  );
}

/** A KPI tile. Missing values show an em dash and a reason instead of a made-up number. */
export function Kpi(props: {
  readonly label: string;
  readonly value: number | string | null | undefined;
  readonly caption?: string;
  readonly unavailableLabel?: string;
  /** A shortcut shown beside the value, such as a button to the list behind the number. */
  readonly action?: ReactNode;
}) {
  const missing = props.value === null || props.value === undefined || props.value === "";
  const shown = typeof props.value === "number" ? formatCount(props.value) : (props.value ?? "");
  return (
    <div
      data-kpi=""
      data-unavailable={missing ? "true" : undefined}
      className="flex min-w-0 flex-col gap-2 rounded-ds-md border border-ds-line bg-ds-card px-4 py-4 text-ds-foreground"
    >
      <span className="text-[0.8125rem] font-medium text-ds-muted [overflow-wrap:anywhere]">
        {props.label}
      </span>
      <span className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <span className="font-sans text-2xl font-semibold tabular-nums">
          {missing ? "-" : shown}
        </span>
        {props.action}
      </span>
      <span className="text-xs text-ds-dim [overflow-wrap:anywhere]">
        {missing ? (props.unavailableLabel ?? "Not available yet") : (props.caption ?? " ")}
      </span>
    </div>
  );
}

/** Hashes, UUIDs and raw payloads stay behind this disclosure. */
export function TechnicalDetails(props: { readonly children: ReactNode; readonly label?: string }) {
  return (
    <details className="group min-w-0 rounded-ds-md border border-ds-line bg-ds-subtle px-3 py-2 text-sm">
      <summary className="cursor-pointer select-none font-medium text-ds-muted">
        {props.label ?? "View technical details"}
      </summary>
      <div className="mt-2 min-w-0 space-y-2">{props.children}</div>
    </details>
  );
}

export function Mono(props: { readonly children: ReactNode }) {
  return <code className="font-mono text-xs break-all">{props.children}</code>;
}

export function CodeBlock(props: { readonly children: string; readonly label?: string }) {
  return (
    <pre
      aria-label={props.label}
      className="max-h-96 min-w-0 overflow-auto rounded-ds-sm border border-ds-line bg-ds-card p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap break-all"
    >
      {props.children}
    </pre>
  );
}

export function CopyableCodeBlock(props: {
  readonly label: string;
  readonly code: string;
  readonly wrap?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="min-w-0 space-y-1.5">
      <div className="flex min-w-0 items-center justify-between gap-2">
        <span className="text-xs font-medium text-ds-foreground">{props.label}</span>
        <Button
          size="sm"
          variant="secondary"
          onClick={() => {
            void navigator.clipboard?.writeText(props.code).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 2000);
            });
          }}
        >
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
      <pre
        aria-label={props.label}
        className={`max-h-96 min-w-0 overflow-auto rounded-ds-sm border border-ds-line bg-ds-subtle p-3 font-mono text-xs leading-relaxed text-ds-foreground ${props.wrap === false ? "whitespace-pre" : "whitespace-pre-wrap break-all"}`}
      >
        {props.code}
      </pre>
    </div>
  );
}

export function CopyField(props: {
  readonly label: string;
  readonly value: string;
  readonly mono?: boolean;
}) {
  const id = useId();
  const [copied, setCopied] = useState(false);
  return (
    <div className="min-w-0 space-y-1.5">
      <label htmlFor={id} className="block text-[0.8125rem] font-medium text-ds-foreground">
        {props.label}
      </label>
      <div className="flex min-w-0 gap-2">
        <input
          id={id}
          readOnly
          value={props.value}
          className={`${inputClass} flex-1 ${props.mono === false ? "" : "font-mono text-xs"}`}
          onFocus={(event) => event.currentTarget.select()}
        />
        <Button
          size="md"
          variant="secondary"
          onClick={() => {
            void navigator.clipboard?.writeText(props.value).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 2000);
            });
          }}
        >
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
    </div>
  );
}

/**
 * The approval prompt every apply action goes through. One store is one workspace, so the store,
 * domain and timezone are always spelled out before anything changes. In live mode they come from
 * the authenticated setup payload, and approval stays blocked until that store is confirmed.
 */
export function ApplyApproval(props: {
  readonly summary: ReactNode;
  readonly disabled?: boolean;
  readonly pending?: boolean;
  readonly onApprove: () => void;
  readonly approveLabel?: string;
}) {
  const { session } = useStudio();
  const tenant = useTenant();
  const blocked = tenantBlock(tenant);
  return (
    <div
      data-apply-approval=""
      data-tenant-state={tenant.state}
      className="min-w-0 space-y-3 rounded-ds-md border border-ds-line bg-ds-subtle p-4 text-sm"
    >
      <div className="min-w-0 text-ds-foreground">{props.summary}</div>
      <dl className="grid min-w-0 gap-2 sm:grid-cols-3">
        <div className="min-w-0">
          <dt className="text-xs text-ds-muted">Store</dt>
          <dd data-apply-store="" className="font-medium [overflow-wrap:anywhere]">
            {tenant.store.name}
          </dd>
        </div>
        <div className="min-w-0">
          <dt className="text-xs text-ds-muted">Domain</dt>
          <dd data-apply-domain="" className="font-medium [overflow-wrap:anywhere]">
            {tenant.store.domain || "Not confirmed yet"}
          </dd>
        </div>
        <div className="min-w-0">
          <dt className="text-xs text-ds-muted">Timezone</dt>
          <dd data-apply-timezone="" className="font-medium [overflow-wrap:anywhere]">
            {tenant.store.timezone ?? "Not known"}
          </dd>
        </div>
      </dl>
      {blocked ? (
        <div
          role="alert"
          data-tenant-block=""
          className={`min-w-0 rounded-ds-md border bg-ds-card p-3 ${tenant.state === "mismatch" ? "border-ds-danger" : "border-ds-line"}`}
        >
          <p className="font-medium text-ds-foreground">{blocked.title}</p>
          <p className="mt-0.5 text-xs text-ds-muted">{blocked.description}</p>
        </div>
      ) : null}
      {session.mode === "sample" ? (
        <p className="text-xs text-ds-muted">Sample mode only. Your live store will not change.</p>
      ) : null}
      <Button
        variant="primary"
        size="sm"
        disabled={props.disabled === true || props.pending === true || !canMutate(tenant)}
        onClick={props.onApprove}
      >
        {props.pending ? "Applying…" : (props.approveLabel ?? "Approve and apply")}
      </Button>
    </div>
  );
}

/** Star rating for decided reviews only. Never render this in the blind queue (16 CFR 465). */
export function RatingStars(props: { readonly rating: number }) {
  const rating = Math.max(0, Math.min(5, Math.round(props.rating)));
  return (
    <span
      role="img"
      aria-label={`${rating} out of 5 stars`}
      data-rating={rating}
      className="inline-flex items-center gap-0.5 text-ds-accent"
    >
      {[1, 2, 3, 4, 5].map((n) => (
        <Star
          key={n}
          aria-hidden="true"
          className="size-3.5"
          fill={n <= rating ? "currentColor" : "none"}
        />
      ))}
    </span>
  );
}

export function SectionCard(props: {
  readonly title: string;
  readonly description?: ReactNode;
  readonly actions?: ReactNode;
  readonly children?: ReactNode;
  readonly badge?: ReactNode;
}) {
  return (
    <Card className="min-w-0 [overflow-wrap:anywhere]">
      <CardHeader>
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <CardTitle>{props.title}</CardTitle>
            {props.description ? <CardDescription>{props.description}</CardDescription> : null}
          </div>
          {props.badge || props.actions ? (
            <div className="flex flex-wrap items-center gap-2">
              {props.badge}
              {props.actions}
            </div>
          ) : null}
        </div>
      </CardHeader>
      {props.children ? (
        <CardContent className="min-w-0 space-y-4">{props.children}</CardContent>
      ) : null}
    </Card>
  );
}

export function Empty(props: { readonly title: string; readonly description?: string }) {
  return (
    <EmptyState
      title={props.title}
      {...(props.description ? { description: props.description } : {})}
      className="min-w-0"
    />
  );
}

export function StatusBadge(props: {
  readonly ok: boolean;
  readonly okLabel: string;
  readonly offLabel: string;
}) {
  return (
    <Badge tone={props.ok ? "ok" : "neutral"}>{props.ok ? props.okLabel : props.offLabel}</Badge>
  );
}

/**
 * Formats an instant in the store's timezone, so every timestamp matches the merchant's clock.
 * When that zone is not known it uses the viewer's, and `Page` says so.
 */
export function useStoreTime(
  timeStyle: "short" | "long" = "short",
): (at: Date | string | null | undefined) => string {
  const { session } = useStudio();
  const formatter = useMemo(
    () =>
      new Intl.DateTimeFormat("en-US", {
        timeZone: session.timezone ?? undefined,
        dateStyle: "medium",
        timeStyle,
      }),
    [session.timezone, timeStyle],
  );
  return useCallback(
    (at: Date | string | null | undefined) => {
      if (!at) return "-";
      const date = typeof at === "string" ? new Date(at) : at;
      if (Number.isNaN(date.getTime())) return "-";
      return formatter.format(date);
    },
    [formatter],
  );
}

/** A labelled native control row; keeps forms consistent and accessible without extra deps. */
export function Field(props: {
  readonly label: string;
  readonly hint?: string;
  readonly error?: string | null;
  readonly children: (id: string) => ReactNode;
}) {
  const id = useId();
  return (
    <div className="min-w-0 space-y-1.5">
      <label htmlFor={id} className="block text-[0.8125rem] font-medium text-ds-foreground">
        {props.label}
      </label>
      {props.children(id)}
      {props.error ? (
        <p role="alert" className="text-xs text-ds-danger">
          {props.error}
        </p>
      ) : props.hint ? (
        <p className="text-xs text-ds-muted">{props.hint}</p>
      ) : null}
    </div>
  );
}

export const inputClass =
  "studio-field block w-full min-w-0 rounded-ds-sm border border-ds-line-strong bg-ds-card px-3 text-sm text-ds-foreground placeholder:text-ds-dim transition-colors hover:border-ds-muted focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ds-foreground disabled:cursor-not-allowed disabled:opacity-50";
