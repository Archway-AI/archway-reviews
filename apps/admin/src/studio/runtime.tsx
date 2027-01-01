import {
  createContext,
  type MouseEvent,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { Button } from "@archwayai/ui";
import { canonicalId } from "../../../../src/domain/uuid.ts";
import {
  type ActorRole,
  type AdminSetupStatus,
  hasSetupTenant,
  isAdminSetupStatus,
  ReviewsAdminApiError,
  type ReviewsAdminClient,
} from "../client.ts";
import type { StudioLocation, StudioRouteId } from "./routes.ts";
import { CONNECTED_STORE_NAME, type StudioSession, type StudioStore } from "./session.ts";
import type { ManualSetupStep } from "./setup.ts";
import { importedBefore, stillImporting } from "./views/importing/parts.ts";

export type Resource<T> =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly data: T }
  | { readonly status: "error"; readonly error: unknown };

export interface Notice {
  readonly id: number;
  readonly tone: "ok" | "warn" | "err" | "ink";
  readonly title: string;
  readonly description?: string;
}

export interface NavigateOptions {
  readonly target?: StudioLocation["target"];
  readonly tab?: string | null;
  readonly focus?: boolean;
}

export interface StudioRuntime {
  readonly client: ReviewsAdminClient;
  readonly session: StudioSession;
  readonly location: StudioLocation;
  navigate(route: StudioRouteId, options?: NavigateOptions): void;
  setTab(tab: string): void;
  setFocus(focus: boolean): void;
  notify(notice: Omit<Notice, "id">): void;
  /** Theme steps the merchant marked done in the setup checklist. */
  readonly confirmedSteps: ReadonlySet<ManualSetupStep>;
  setStepConfirmed(step: ManualSetupStep, done: boolean): void;
  /** Bumped after any mutation so dependent resources (counts, setup progress) reload. */
  readonly revision: number;
  invalidate(): void;
}

/** The runtime plus the one setup status resource every consumer reads and reloads. */
export interface StudioState extends StudioRuntime {
  readonly setup: SetupStatusResource;
}

const RuntimeContext = createContext<StudioRuntime | null>(null);
const StudioContext = createContext<StudioState | null>(null);

export const SETUP_STATUS_KEY = "getSetupStatus";

/**
 * Which store live mutations act on. Sample sessions trust the boot session. Live sessions trust
 * only the authenticated setup payload, and in a Shopify frame it must name the frame's shop.
 */
export type TenantBinding =
  | { readonly state: "sample"; readonly store: StudioStore }
  | { readonly state: "verifying"; readonly store: StudioStore }
  | { readonly state: "unverified"; readonly store: StudioStore; readonly error: unknown }
  | { readonly state: "verified"; readonly store: StudioStore; readonly tenantId: string }
  | {
      readonly state: "mismatch";
      readonly store: StudioStore;
      readonly tenantId: string;
      readonly expectedDomain: string;
    };

function hostnameOf(url: string | null): string {
  if (!url) return "";
  return URL.parse(url)?.hostname ?? "";
}

/** The setup resource as `useResource` reports it, including whether a refresh is in flight or failed. */
export type SetupResource = Resource<AdminSetupStatus> & {
  readonly refreshing?: boolean;
  readonly refreshError?: unknown;
  readonly stale?: boolean;
};

export type SetupStatusResource = SetupResource & { readonly reload: () => void };

const invalidSetup = () =>
  new ReviewsAdminApiError(200, "invalid_response", "Setup status response was invalid.");

export function bindTenant(session: StudioSession, setup: SetupResource): TenantBinding {
  const sessionStore: StudioStore = {
    name: session.storeName,
    domain: session.storeDomain,
    timezone: session.timezone,
  };
  if (session.mode === "sample") return { state: "sample", store: sessionStore };
  if (setup.status === "loading" || setup.refreshing === true)
    return { state: "verifying", store: sessionStore };
  if (setup.status === "error")
    return { state: "unverified", store: sessionStore, error: setup.error };
  if (setup.stale === true || (setup.refreshError ?? null) !== null)
    return { state: "unverified", store: sessionStore, error: setup.refreshError };
  if (!hasSetupTenant(setup.data))
    return {
      state: "unverified",
      store: sessionStore,
      error: invalidSetup(),
    };
  const { host, tenantId } = setup.data;
  if (session.shopifyEmbedded) {
    // A Shopify frame names its shop: the tenant must name the same shop, never a guess.
    const shop = host.shopDomain?.toLowerCase() ?? "";
    if (!shop || shop !== session.storeDomain)
      return {
        state: "mismatch",
        store: { name: shop || CONNECTED_STORE_NAME, domain: shop, timezone: session.timezone },
        tenantId,
        expectedDomain: session.storeDomain,
      };
    return { state: "verified", store: { ...sessionStore, domain: shop }, tenantId };
  }
  const domain = (host.shopDomain ?? hostnameOf(host.storefrontBaseUrl)).toLowerCase();
  if (!domain)
    // Authenticated but no shop or storefront yet: name the tenant itself so approval is explicit.
    return {
      state: "verified",
      store: {
        name: `Tenant ${tenantId.slice(0, 8)}`,
        domain: `tenant:${tenantId}`,
        timezone: session.timezone,
      },
      tenantId,
    };
  const name = domain === session.storeDomain ? session.storeName : domain;
  return { state: "verified", store: { name, domain, timezone: session.timezone }, tenantId };
}

export const TenantContext = createContext<TenantBinding | null>(null);

/** The store live mutations act on, derived from authenticated tenant data. */
export function useTenant(): TenantBinding {
  const tenant = useContext(TenantContext);
  const runtime = useContext(RuntimeContext);
  if (tenant) return tenant;
  const session = runtime?.session;
  const store = session
    ? { name: session.storeName, domain: session.storeDomain, timezone: session.timezone }
    : { name: CONNECTED_STORE_NAME, domain: "", timezone: null };
  return session?.mode === "sample" ? { state: "sample", store } : { state: "verifying", store };
}

export function canMutate(tenant: TenantBinding): boolean {
  return tenant.state === "sample" || tenant.state === "verified";
}

/**
 * Loads setup status once for the whole Studio. The tenant binding, the rail and the setup views
 * all read and reload this one resource, so a successful retry anywhere verifies the tenant. A
 * payload that is not a complete setup status (for example a malformed preload) is an error.
 */
function SharedSetup(props: { readonly runtime: StudioRuntime; readonly children: ReactNode }) {
  const { client } = props.runtime;
  const loaded = useResource<AdminSetupStatus>(SETUP_STATUS_KEY, async () =>
    client.getSetupStatus(),
  );
  const setup: SetupStatusResource =
    loaded.status === "ready" && !isAdminSetupStatus(loaded.data)
      ? {
          status: "error",
          error: invalidSetup(),
          reload: loaded.reload,
          refreshing: loaded.refreshing,
          refreshError: loaded.refreshError,
          stale: loaded.stale,
        }
      : loaded;
  return (
    <StudioContext value={{ ...props.runtime, setup }}>
      <TenantContext value={bindTenant(props.runtime.session, setup)}>
        {props.children}
      </TenantContext>
    </StudioContext>
  );
}
const CacheContext = createContext<Map<string, unknown>>(new Map());
const FetchSeqContext = createContext<{ current: number } | null>(null);

export type MetaWriteOutcome = "ok" | "indeterminate" | "rejected";

export interface MetaWriteTracker {
  start(reviewId: string): void;
  end(reviewId: string, outcome: MetaWriteOutcome): void;
  settleListFetch(settledFetchId: number): void;
  isBusy(reviewId: string, settledFetchId: number): boolean;
}

const MetaWriteContext = createContext<MetaWriteTracker | null>(null);

export function useMetaWrites(): MetaWriteTracker {
  const tracker = useContext(MetaWriteContext);
  if (!tracker) throw new Error("useMetaWrites must be used inside <StudioProvider>");
  return tracker;
}

/**
 * Tracks mounted resource consumers whose background refresh failed while they still show older
 * data. Those consumers are `stale`: the data on screen may no longer match the server. Entries are
 * keyed per consumer, so one consumer's successful refresh never hides another consumer's stale data.
 */
interface RefreshState {
  readonly slow: ReadonlySet<() => void>;
  setSlow(reload: () => void, pending: boolean): void;
  /** The first refresh error among stale resources, or null when every resource is fresh. */
  readonly refreshError: unknown;
  readonly stale: boolean;
  report(consumer: string, error: unknown): void;
}

export const NO_REFRESH_ERROR = Symbol("no refresh error");

/** The next failure map after `key` refreshed (error is `NO_REFRESH_ERROR`) or failed with `error`. */
export function recordRefresh(
  prev: ReadonlyMap<string, unknown>,
  key: string,
  error: unknown,
): ReadonlyMap<string, unknown> {
  if (error === NO_REFRESH_ERROR) {
    if (!prev.has(key)) return prev;
    const next = new Map(prev);
    next.delete(key);
    return next;
  }
  if (prev.get(key) === error) return prev;
  return new Map(prev).set(key, error);
}
const RefreshContext = createContext<RefreshState | null>(null);

export function useRefreshState(): Pick<RefreshState, "refreshError" | "stale"> & {
  readonly retry: () => void;
} {
  const refresh = useContext(RefreshContext);
  const runtime = useContext(RuntimeContext);
  return {
    refreshError: refresh?.refreshError ?? null,
    stale: refresh?.stale ?? false,
    retry: () => runtime?.invalidate(),
  };
}

/** Warns that what is on screen may be out of date, with a way to try loading it again. */
export function RefreshBanner() {
  const { stale, retry } = useRefreshState();
  const slow = useContext(RefreshContext)?.slow;
  return (
    <>
      {stale ? <RefreshNotice onRetry={retry} /> : null}
      {slow?.size ? (
        <div role="status" className="mb-4 flex flex-wrap items-center gap-3 text-sm">
          Loading is taking longer than usual.
          <Button size="sm" variant="secondary" onClick={() => slow.forEach((reload) => reload())}>
            Try again
          </Button>
        </div>
      ) : null}
    </>
  );
}

export function RefreshNotice(props: { readonly onRetry: () => void }) {
  return (
    <div
      role="alert"
      data-refresh-error=""
      className="mb-4 flex min-w-0 flex-wrap items-center justify-between gap-3 rounded-ds-md border border-ds-line bg-ds-card p-3 text-sm"
    >
      <p className="min-w-0 text-ds-foreground">
        We couldn't refresh this page. What you see may be out of date, so check before you act on
        it.
      </p>
      <Button size="sm" variant="secondary" onClick={props.onRetry}>
        Retry refresh
      </Button>
    </div>
  );
}

export function useStudio(): StudioState {
  const studio = useContext(StudioContext);
  if (!studio) throw new Error("useStudio must be used inside <StudioProvider>");
  return studio;
}

/** Store-wide counts from setup status (the numbers the menu shows), or null until they load. */
export function useSetupCounts(): AdminSetupStatus["counts"] | null {
  const { setup } = useStudio();
  return setup.status === "ready" ? setup.data.counts : null;
}

/**
 * The signed-in operator's role from setup status. `locked` is true only when the API says the
 * operator is a moderator: an older API that sends no role keeps lead controls on, and the API
 * still refuses what the role may not do.
 */
export function useLeadOnly(): { readonly role: ActorRole | null; readonly locked: boolean } {
  const { setup } = useStudio();
  const role = setup.status === "ready" ? (setup.data.actorRole ?? null) : null;
  return { role, locked: role === "moderator" };
}

export function StudioProvider(props: {
  readonly runtime: StudioRuntime;
  /** Seeds resources by key, so server renders and tests show data without effects. */
  readonly preload?: ReadonlyMap<string, unknown>;
  readonly children: ReactNode;
}) {
  const cache = useMemo(() => new Map(props.preload ?? []), [props.preload]);
  const fetchSeqRef = useRef(0);
  const runtimeRef = useRef(props.runtime);
  runtimeRef.current = props.runtime;
  const [pendingMetaWrites, setPendingMetaWrites] = useState<ReadonlyMap<string, number>>(
    new Map(),
  );
  const [awaitingMetaRefresh, setAwaitingMetaRefresh] = useState<ReadonlyMap<string, number>>(
    new Map(),
  );
  const startMetaWrite = useCallback((reviewId: string) => {
    const id = canonicalId(reviewId);
    setPendingMetaWrites((prev) => new Map(prev).set(id, (prev.get(id) ?? 0) + 1));
  }, []);
  const endMetaWrite = useCallback((reviewId: string, outcome: MetaWriteOutcome) => {
    const id = canonicalId(reviewId);
    setPendingMetaWrites((prev) => {
      const count = (prev.get(id) ?? 0) - 1;
      const next = new Map(prev);
      if (count > 0) next.set(id, count);
      else next.delete(id);
      return next;
    });
    if (outcome === "ok" || outcome === "indeterminate") {
      const requiredFetchId = fetchSeqRef.current + 1;
      setAwaitingMetaRefresh((prev) =>
        new Map(prev).set(id, Math.max(prev.get(id) ?? 0, requiredFetchId)),
      );
      if (outcome === "indeterminate") {
        runtimeRef.current.invalidate();
      }
    }
  }, []);
  const settleListFetch = useCallback((settledFetchId: number) => {
    if (settledFetchId === 0) return;
    setAwaitingMetaRefresh((prev) => {
      let changed = false;
      const next = new Map(prev);
      for (const [id, requiredFetchId] of prev) {
        if (settledFetchId >= requiredFetchId) {
          next.delete(id);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, []);
  const isMetaBusy = useCallback(
    (reviewId: string, settledFetchId: number) => {
      const id = canonicalId(reviewId);
      return (
        (pendingMetaWrites.get(id) ?? 0) > 0 || (awaitingMetaRefresh.get(id) ?? 0) > settledFetchId
      );
    },
    [pendingMetaWrites, awaitingMetaRefresh],
  );
  const metaWrites = useMemo<MetaWriteTracker>(
    () => ({
      start: startMetaWrite,
      end: endMetaWrite,
      settleListFetch,
      isBusy: isMetaBusy,
    }),
    [startMetaWrite, endMetaWrite, settleListFetch, isMetaBusy],
  );
  const [failures, setFailures] = useState<ReadonlyMap<string, unknown>>(new Map());
  const report = useCallback(
    (key: string, error: unknown) => setFailures((prev) => recordRefresh(prev, key, error)),
    [],
  );
  const [slow, setPendingReads] = useState<ReadonlySet<() => void>>(new Set());
  const setSlow = useCallback((reload: () => void, pending: boolean) => {
    setPendingReads((prev) => {
      if (prev.has(reload) === pending) return prev;
      const next = new Set(prev);
      if (pending) next.add(reload);
      else next.delete(reload);
      return next;
    });
  }, []);
  const refresh = useMemo<RefreshState>(
    () => ({
      slow,
      setSlow,
      refreshError: failures.size > 0 ? [...failures.values()][0] : null,
      stale: failures.size > 0,
      report,
    }),
    [failures, report, slow, setSlow],
  );
  return (
    <RuntimeContext value={props.runtime}>
      <RefreshContext value={refresh}>
        <FetchSeqContext value={fetchSeqRef}>
          <MetaWriteContext value={metaWrites}>
            <CacheContext value={cache}>
              <SharedSetup runtime={props.runtime}>{props.children}</SharedSetup>
            </CacheContext>
          </MetaWriteContext>
        </FetchSeqContext>
      </RefreshContext>
    </RuntimeContext>
  );
}

/**
 * Loads `key` with `load`, keeping the last good value while it revalidates. The key must name the
 * call and its arguments (for example `listDecidedReviews:{"state":"published"}`); it is the cache
 * and preload identity. Resources reload when the key or the runtime revision changes.
 */
export function useResource<T>(
  key: string,
  load: () => Promise<T>,
): Resource<T> & {
  readonly reload: () => void;
  readonly refreshing: boolean;
  /** This consumer's last background refresh failed while older data stayed on screen. */
  readonly refreshError: unknown;
  readonly stale: boolean;
  /** Generation counter of the most recent fetch started for this resource. */
  readonly fetchId: number;
  /** Generation counter of the latest fetch that succeeded for the active key (0 if none yet). */
  readonly settledFetchId: number;
  /** Synchronously reads the latest started fetch generation, safe inside async callbacks. */
  readonly currentFetchId: () => number;
} {
  const cache = useContext(CacheContext);
  const runtime = useContext(RuntimeContext);
  const report = useContext(RefreshContext)?.report;
  const consumer = useId();
  const revision = runtime?.revision ?? 0;
  const [local, setLocal] = useState(0);
  const loadRef = useRef(load);
  loadRef.current = load;
  const sharedFetchSeqRef = useContext(FetchSeqContext);
  const localFetchSeqRef = useRef(0);
  const fetchSeqRef = sharedFetchSeqRef ?? localFetchSeqRef;
  const cached = cache.has(key) ? ({ status: "ready", data: cache.get(key) as T } as const) : null;
  const [state, setState] = useState<{ readonly key: string; readonly resource: Resource<T> }>({
    key,
    resource: cached ?? { status: "loading" },
  });
  const [fetchGen, setFetchGen] = useState<{
    readonly key: string;
    readonly started: number;
    readonly settled: number;
  }>({ key, started: 0, settled: 0 });
  const [refreshing, setRefreshing] = useState(false);
  const [failed, setFailed] = useState<{ readonly key: string; readonly error: unknown } | null>(
    null,
  );

  useEffect(() => {
    let live = true;
    const id = ++fetchSeqRef.current;
    setRefreshing(true);
    setFetchGen((prev) => ({
      key,
      started: id,
      settled: prev.key === key ? prev.settled : 0,
    }));
    loadRef.current().then(
      (data) => {
        if (!live) return;
        cache.set(key, data);
        report?.(consumer, NO_REFRESH_ERROR);
        setFailed(null);
        setState({ key, resource: { status: "ready", data } });
        setFetchGen({ key, started: fetchSeqRef.current, settled: id });
        setRefreshing(false);
      },
      (error: unknown) => {
        if (!live) return;
        // Older data is still on screen: keep it, but say it is stale instead of failing silently.
        if (cache.has(key)) {
          report?.(consumer, error);
          setFailed({ key, error });
        }
        setState((prev) =>
          prev.key === key && prev.resource.status === "ready"
            ? prev
            : cache.has(key)
              ? { key, resource: { status: "ready", data: cache.get(key) as T } }
              : { key, resource: { status: "error", error } },
        );
        setRefreshing(false);
      },
    );
    return () => {
      live = false;
    };
  }, [cache, consumer, key, report, revision, local]);

  useEffect(() => () => report?.(consumer, NO_REFRESH_ERROR), [consumer, key, report]);

  const resource =
    state.key === key ? state.resource : (cached ?? ({ status: "loading" } as const));
  const reload = useCallback(() => setLocal((n) => n + 1), []);
  const setSlow = useContext(RefreshContext)?.setSlow;
  useEffect(() => {
    if (!refreshing || !setSlow) return;
    // Offer another read without cancelling the one in progress.
    const timer = setTimeout(() => setSlow(reload, true), 5000);
    return () => {
      clearTimeout(timer);
      setSlow(reload, false);
    };
  }, [refreshing, setSlow, reload, key, local, revision]);
  const currentFetchId = useCallback(() => fetchSeqRef.current, []);
  const refreshError = failed?.key === key ? failed.error : null;
  const fetchId = fetchGen.key === key ? fetchGen.started : fetchSeqRef.current;
  const settledFetchId = fetchGen.key === key ? fetchGen.settled : 0;
  return {
    ...resource,
    reload,
    refreshing,
    refreshError,
    stale: refreshError !== null,
    fetchId,
    settledFetchId,
    currentFetchId,
  };
}

interface ActionOptions<R> {
  readonly errorShownInline?: (error: unknown) => boolean;
  readonly success?: string | ((result: R) => string);
  readonly invalidate?: boolean;
  readonly onSuccess?: (result: R) => void;
}

interface ActionState<A extends readonly unknown[], R> {
  readonly pending: boolean;
  readonly error: unknown;
  readonly run: (...args: A) => Promise<R | undefined>;
}

function useActionRunner<A extends readonly unknown[], R>(
  run: (...args: A) => Promise<R>,
  options: ActionOptions<R>,
  defaultInvalidate: boolean,
  gate: () => boolean,
): ActionState<A, R> {
  const { notify, invalidate } = useStudio();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const runRef = useRef(run);
  runRef.current = run;
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const gateRef = useRef(gate);
  gateRef.current = gate;
  const execute = useCallback(
    async (...args: A) => {
      if (!gateRef.current()) return undefined;
      setPending(true);
      setError(null);
      try {
        const result = await runRef.current(...args);
        const { success, onSuccess } = optionsRef.current;
        if (success)
          notify({ tone: "ok", title: typeof success === "string" ? success : success(result) });
        onSuccess?.(result);
        if (optionsRef.current.invalidate ?? defaultInvalidate) invalidate();
        return result;
      } catch (caught) {
        setError(caught);
        if (optionsRef.current.errorShownInline?.(caught)) return undefined;
        const { title, description } = describeError(caught);
        notify({ tone: "err", title, description });
        return undefined;
      } finally {
        setPending(false);
      }
    },
    [notify, invalidate, defaultInvalidate],
  );
  return { pending, error, run: execute };
}

/**
 * Runs a mutation with pending state, a success notice, and honest error copy. Live mutations run
 * only once the authenticated store is verified: `blocked` is true until then, and `disabled`
 * (pending or blocked) is what mutation controls should bind to.
 */
export function useAction<A extends readonly unknown[], R>(
  run: (...args: A) => Promise<R>,
  options: ActionOptions<R> = {},
): ActionState<A, R> & { readonly blocked: boolean; readonly disabled: boolean } {
  const { notify } = useStudio();
  const tenant = useTenant();
  const tenantRef = useRef(tenant);
  tenantRef.current = tenant;
  const action = useActionRunner(run, options, true, () => {
    const block = tenantBlock(tenantRef.current);
    if (block) notify({ tone: "err", ...block });
    return block === null;
  });
  const blocked = !canMutate(tenant);
  return { ...action, blocked, disabled: blocked || action.pending };
}

/** Runs a read-only request (previews, lookups, validation, dry runs). Never gated on the store. */
export function useReadAction<A extends readonly unknown[], R>(
  run: (...args: A) => Promise<R>,
  options: ActionOptions<R> = {},
): ActionState<A, R> {
  return useActionRunner(run, options, false, () => true);
}

/** Why approval is blocked for this tenant binding, or null when changes may go ahead. */
export function tenantBlock(
  tenant: TenantBinding,
): { readonly title: string; readonly description: string } | null {
  switch (tenant.state) {
    case "sample":
    case "verified":
      return null;
    case "verifying":
      return {
        title: "Checking which store you're signed in to",
        description: "Approval unlocks once the Reviews service confirms your store.",
      };
    case "unverified":
      return {
        title: "We couldn't confirm your store",
        description:
          "Changes stay blocked until the Reviews service confirms your store. Try again, or reload the page.",
      };
    case "mismatch":
      return STORE_MISMATCH_COPY;
  }
}

export const STORE_MISMATCH_COPY = {
  title: "Store mismatch: changes are blocked",
  description:
    "The Reviews account you're signed in to belongs to a different store than this Shopify admin. Reload from the right store before making changes.",
} as const;

export interface ErrorCopy {
  readonly title: string;
  readonly description: string;
}

/** Plain merchant copy for API failures, with what to do next. */
export function describeError(error: unknown): ErrorCopy {
  if (error instanceof ReviewsAdminApiError) {
    if (error.status === 401)
      return { title: "Your session expired", description: "Reload the page to sign in again." };
    if (error.status === 402)
      return {
        title: "Not included in your plan",
        description: "Upgrade your plan in Settings under Billing to use this feature.",
      };
    if (error.code === "store_selection_required")
      return {
        title: "Choose a store first",
        description: "Pick the store for this workspace in Archway Console, then reload.",
      };
    if (error.code === "DESTRUCTIVE_NOT_AUTHORIZED")
      return {
        title: "Confirm the removals first",
        description: "This change removes settings. Tick the confirmation and apply again.",
      };
    if (error.code === "actor_not_allowed" || error.status === 403)
      return {
        title: "You don't have permission for this",
        description: "Ask a store lead to make this change.",
      };
    if (error.status === 404)
      return {
        title: "Not found",
        description: "It may have been removed. Refresh and try again.",
      };
    if (error.code === "group_already_exists")
      return {
        title: "That group key is already in use",
        description: "Choose a different key, or add products to the existing group instead.",
      };
    if (importedBefore(error))
      return {
        title: "This file is already imported",
        description: "Check Activity for earlier counts and warnings.",
      };
    if (stillImporting(error))
      return {
        title: "This file is still being imported",
        description: "Run the same file again in 15 minutes. It goes on from where it stopped.",
      };
    if (
      error.code === "command_conflict" &&
      error.detail &&
      typeof error.detail === "object" &&
      "reason" in error.detail &&
      error.detail.reason === "reply_already_attempted"
    )
      return {
        title: "This reply was already attempted",
        description:
          "Check reply history and delivery before clearing the draft to start a new reply.",
      };
    if (error.status === 409)
      return {
        title: "This changed since you opened it",
        description: "Refresh to see the latest version, then try again.",
      };
    if (
      error.code === "invalid_content" &&
      (error.detail as { reason?: unknown } | null)?.reason === "insufficient_reviews"
    )
      return {
        title: "Too few published reviews to summarize",
        description: "Try again after at least three reviews are published.",
      };
    if (error.status === 422 || error.code === "invalid_command")
      return {
        title: "Check the highlighted fields",
        description: "Some values were not accepted.",
      };
    if (error.status === 503 && error.code === "busy")
      return {
        title: "Another change is still being saved",
        description:
          "Nothing was changed. This can happen while reviews are being imported. Try again in a moment.",
      };
    if (error.status === 429)
      return { title: "Too many requests", description: "Wait a moment and try again." };
    return {
      title: "The Reviews service had a problem",
      description: `Try again in a moment. (Error ${error.status})`,
    };
  }
  return {
    title: "Couldn't reach the Reviews service",
    description: "Check your connection and try again.",
  };
}

export function useNotices(): {
  readonly notices: readonly Notice[];
  readonly notify: (notice: Omit<Notice, "id">) => void;
  readonly dismiss: (id: number) => void;
} {
  const [notices, setNotices] = useState<readonly Notice[]>([]);
  const next = useRef(1);
  const dismiss = useCallback(
    (id: number) => setNotices((all) => all.filter((n) => n.id !== id)),
    [],
  );
  const notify = useCallback(
    (notice: Omit<Notice, "id">) => {
      const id = next.current++;
      setNotices((all) => [...all.slice(-2), { ...notice, id }]);
      setTimeout(() => dismiss(id), notice.tone === "err" ? 8000 : 4000);
    },
    [dismiss],
  );
  return { notices, notify, dismiss };
}

/** Intercepts plain left clicks on in-app links so navigation stays client-side. */
export function useLinkHandler(navigate: StudioRuntime["navigate"]) {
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
