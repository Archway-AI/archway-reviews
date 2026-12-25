// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdminSetupStatus, ReviewsAdminClient } from "../src/client.ts";
import {
  AUTO_SIGN_IN_COOLDOWN_MS,
  authorizeUrl,
  canAutoStartSignIn,
  createStudioAuth,
  extractJwtStoreId,
  extractOidcDisplayName,
  isExplicitSignOutParam,
  LAUNCH_GUARD_KEY,
  markAutoStartSignIn,
  planSilentSignIn,
  readAuthErrorParam,
  readJwtDisplayClaims,
  SIGNED_OUT_KEY,
  storeIdParam,
  stripAuthParams,
  type StudioAuth,
  type StudioAuthEnv,
  withSignedOutParam,
} from "../src/studio/auth.ts";
import type { StudioLocation } from "../src/studio/routes.ts";
import { SETUP_STATUS_KEY, StudioProvider, type StudioRuntime } from "../src/studio/runtime.tsx";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import {
  DEFAULT_OPERATOR_NAME,
  initialsOf,
  parseStudioSession,
  sampleStudioSession,
  type StudioOidcConfig,
  type StudioSession,
} from "../src/studio/session.ts";
import {
  computeAccountInitials,
  defaultReviewsTab,
  formatCount,
  isShadowModeActive,
  resolveActiveStoreDisplay,
  resolveOperatorDisplayName,
  shouldCollapseOverviewSetup,
} from "../src/studio/shell-chrome.ts";
import { SignInScreen, StudioApp, type StudioViews } from "../src/studio/StudioApp.tsx";
import { OverviewView } from "../src/studio/views/OverviewView.tsx";
import { ReviewsView } from "../src/studio/views/ReviewsView.tsx";
import {
  decidedReviewsKey,
  INITIAL_DECIDED_FILTERS,
} from "../src/studio/views/reviews/DecidedTab.tsx";
import { moderationAlertsKey, moderationQueueKey } from "../src/studio/views/reviews/QueueTab.tsx";
import { CONSOLE_URL, FRAME_ANSWER } from "./console-frame-fixture.ts";
import { setupStatus } from "./setup-fixture.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ORIGIN = "https://studio.example.test";
const ISSUER = "https://console.example.test";
const STORE_A = "6f2c3b1a-1111-4222-8333-944455556666";
const STORE_B = "7a3d4c2b-2222-4333-9444-a55566667777";

function encodeSegment(obj: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
}

function fakeJwt(payload: Record<string, unknown>): string {
  return `${encodeSegment({ alg: "RS256", typ: "JWT" })}.${encodeSegment(payload)}.sig`;
}

function StubView() {
  return <p>ok</p>;
}

function memoryStorage(): StudioAuthEnv["storage"] & { readonly data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
  };
}

const BETTER_AUTH_OIDC: StudioOidcConfig = {
  issuer: ISSUER,
  clientId: "archway-reviews-client",
  audience: "https://api.reviews.example.test",
  scopes: "profile",
  authorizeEndpoint: `${ISSUER}/api/auth/oauth2/authorize`,
  resource: "https://api.reviews.example.test",
};

function makeAuthEnv(
  overrides: Partial<StudioAuthEnv> & { search?: string; pathname?: string } = {},
) {
  const storage = memoryStorage();
  const assign = vi.fn();
  const replaceUrl = vi.fn();
  const location = {
    origin: ORIGIN,
    pathname: overrides.pathname ?? "/reviews",
    search: overrides.search ?? "",
    hash: "",
    assign,
  };
  let now = 2_000_000;
  const env: StudioAuthEnv = {
    storage,
    location,
    isTopLevel: () => true,
    crypto: globalThis.crypto,
    fetchImpl: vi.fn<typeof fetch>(async () =>
      Response.json({
        accessToken: fakeJwt({ sub: "usr_1", name: "Maya Wu", store_id: STORE_A }),
        expiresIn: 600,
      }),
    ),
    now: () => now,
    replaceUrl,
    ...overrides,
  };
  return { env, storage, location, assign, replaceUrl, tick: (ms: number) => (now += ms) };
}

let cleanup: (() => void) | null = null;
afterEach(() => {
  cleanup?.();
  cleanup = null;
  window.history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
});

const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 25)));

function mount(node: React.ReactElement) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  act(() => root.render(node));
  cleanup = () => {
    act(() => root.unmount());
    container.remove();
  };
  return container;
}

describe("Wave 15 silent Console OIDC passthrough & anti-loop cooldown", () => {
  it("plans auto_sign_in on clean unauthenticated entry and respects 60s anti-loop cooldown", () => {
    const storage = memoryStorage();
    const now = 1_000_000;
    const plan1 = planSilentSignIn({
      search: `?store_id=${STORE_A}&tab=published`,
      status: "signed-out",
      isTopLevel: true,
      hasStorage: true,
      signedOutMarker: false,
      canAutoStart: (key) => canAutoStartSignIn(storage, key, now),
    });
    expect(plan1).toEqual({
      action: "auto_sign_in",
      targetKey: `store:${STORE_A}`,
      storeId: STORE_A,
    });

    markAutoStartSignIn(storage, `store:${STORE_A}`, now);
    expect(
      canAutoStartSignIn(storage, `store:${STORE_A}`, now + AUTO_SIGN_IN_COOLDOWN_MS - 1),
    ).toBe(false);
    const planCooldown = planSilentSignIn({
      search: `?store_id=${STORE_A}`,
      status: "signed-out",
      isTopLevel: true,
      hasStorage: true,
      signedOutMarker: false,
      canAutoStart: (key) => canAutoStartSignIn(storage, key, now + 30_000),
    });
    expect(planCooldown).toEqual({ action: "manual_sign_in", reason: "cooldown" });

    expect(canAutoStartSignIn(storage, `store:${STORE_A}`, now + AUTO_SIGN_IN_COOLDOWN_MS)).toBe(
      true,
    );
    expect(canAutoStartSignIn(storage, `store:${STORE_B}`, now + 5_000)).toBe(true);
  });

  it("halts auto sign-in for ?signed_out=1, ?auth_error=, ?error=, failed callback, expired, framed, and blocked storage", () => {
    expect(isExplicitSignOutParam("?signed_out=1")).toBe(true);
    expect(isExplicitSignOutParam("?signed_out=true")).toBe(true);
    expect(isExplicitSignOutParam("?signed_out=0")).toBe(false);
    expect(readAuthErrorParam("?error=access_denied")).toMatch(/cancelled or access was denied/i);
    expect(readAuthErrorParam("?auth_error=1")).toMatch(/could not be completed/i);
    expect(readAuthErrorParam("?tab=queue")).toBeNull();

    const base = {
      status: "signed-out" as const,
      isTopLevel: true,
      hasStorage: true,
      signedOutMarker: false,
      canAutoStart: () => true,
    };
    expect(planSilentSignIn({ ...base, search: "?signed_out=1" })).toEqual({
      action: "manual_sign_in",
      reason: "signed_out",
    });
    expect(planSilentSignIn({ ...base, search: "", signedOutMarker: true })).toEqual({
      action: "manual_sign_in",
      reason: "signed_out",
    });
    expect(planSilentSignIn({ ...base, search: "?auth_error=1" })).toMatchObject({
      action: "manual_sign_in",
      reason: "auth_error",
    });
    expect(planSilentSignIn({ ...base, search: "?error=access_denied" })).toMatchObject({
      action: "manual_sign_in",
      reason: "auth_error",
    });
    expect(planSilentSignIn({ ...base, search: "", signInFailed: true })).toMatchObject({
      action: "manual_sign_in",
      reason: "auth_error",
    });
    expect(planSilentSignIn({ ...base, search: "", status: "unauthorized" })).toEqual({
      action: "manual_sign_in",
      reason: "expired",
    });
    expect(planSilentSignIn({ ...base, search: "", isTopLevel: false })).toEqual({
      action: "manual_sign_in",
      reason: "framed",
    });
    expect(planSilentSignIn({ ...base, search: "", hasStorage: false })).toEqual({
      action: "manual_sign_in",
      reason: "storage_unavailable",
    });
  });

  it("preserves store_id and clean returnTo through Better Auth authorizeUrl and strips transient auth params", async () => {
    expect(storeIdParam(`?store_id=${STORE_A.toUpperCase()}`)).toBe(STORE_A);
    expect(storeIdParam("?store_id=not-a-uuid")).toBeNull();
    expect(
      stripAuthParams("/reviews", `?store_id=${STORE_A}&tab=published&signed_out=1&auth_error=1`),
    ).toBe(`/reviews?store_id=${STORE_A}&tab=published`);
    expect(withSignedOutParam("/reviews", `?store_id=${STORE_A}&auth_error=1`)).toBe(
      `/reviews?store_id=${STORE_A}&signed_out=1`,
    );

    const url = new URL(
      authorizeUrl(BETTER_AUTH_OIDC, {
        redirectUri: `${ORIGIN}/auth/callback`,
        state: "s-1",
        codeChallenge: "c-1",
        storeScope: null,
        storeId: STORE_A,
      }),
    );
    expect(url.searchParams.get("store_id")).toBe(STORE_A);
    expect(url.searchParams.get("resource")).toBe(BETTER_AUTH_OIDC.resource);
    expect(url.searchParams.get("scope")).toBe("profile");

    const { env, location, assign, storage } = makeAuthEnv({
      pathname: "/reviews",
      search: `?store_id=${STORE_A}&tab=published&signed_out=1`,
    });
    const auth = createStudioAuth(BETTER_AUTH_OIDC, env);
    expect(await auth.startAutoSignIn?.(`store:${STORE_A}`)).toBe("redirected");
    expect(storage.getItem(LAUNCH_GUARD_KEY)).not.toBeNull();
    const redirected = new URL(String(assign.mock.calls[0]?.[0]));
    expect(redirected.searchParams.get("store_id")).toBe(STORE_A);
    const state = redirected.searchParams.get("state") ?? "";
    location.pathname = "/auth/callback";
    location.search = `?code=abc&state=${state}`;
    const done = await auth.completeSignIn();
    expect(done).toEqual({ ok: true, returnTo: `/reviews?store_id=${STORE_A}&tab=published` });
    expect(auth.getOperatorName?.()).toBe("Maya Wu");
    expect(auth.getStoreId?.()).toBe(STORE_A);
    expect(storage.getItem(LAUNCH_GUARD_KEY)).toBeNull();
    expect(storage.getItem(SIGNED_OUT_KEY)).toBeNull();
  });

  it("auto-starts PKCE sign-in in browser SignInScreen and stops on cooldown or ?signed_out=1", async () => {
    const { env, assign, storage } = makeAuthEnv({ search: `?store_id=${STORE_A}` });
    const auth = createStudioAuth(BETTER_AUTH_OIDC, env);
    const container = mount(<SignInScreen auth={auth} />);
    await settle();
    expect(assign).toHaveBeenCalledTimes(1);
    expect(container.querySelector("[data-sign-in-redirecting]")).not.toBeNull();
    expect(storage.getItem(LAUNCH_GUARD_KEY)).not.toBeNull();

    // Second mount within 60s cooldown renders calm non-looping fallback without redirecting again.
    cleanup?.();
    const fallback = mount(<SignInScreen auth={auth} />);
    await settle();
    expect(assign).toHaveBeenCalledTimes(1);
    expect(fallback.querySelector("[data-sign-in]")).not.toBeNull();
    expect(fallback.querySelector("[data-sign-in-reason='cooldown']")).not.toBeNull();

    // Explicit ?signed_out=1 renders calm signed-out fallback without redirecting.
    cleanup?.();
    const signedOutEnv = makeAuthEnv({ search: "?signed_out=1" });
    const signedOutAuth = createStudioAuth(BETTER_AUTH_OIDC, signedOutEnv.env);
    const signedOutContainer = mount(<SignInScreen auth={signedOutAuth} />);
    await settle();
    expect(signedOutEnv.assign).not.toHaveBeenCalled();
    expect(signedOutContainer.textContent).toContain("You're signed out");
    expect(signedOutContainer.querySelector("[data-sign-in-reason='signed_out']")).not.toBeNull();

    // Explicit ?error=access_denied renders calm alert fallback without redirecting.
    cleanup?.();
    const errorEnv = makeAuthEnv({ search: "?error=access_denied" });
    const errorAuth = createStudioAuth(BETTER_AUTH_OIDC, errorEnv.env);
    const errorContainer = mount(<SignInScreen auth={errorAuth} />);
    await settle();
    expect(errorEnv.assign).not.toHaveBeenCalled();
    expect(errorContainer.querySelector("[data-sign-in-error]")?.textContent).toMatch(
      /cancelled or access was denied/i,
    );
  });

  it("marks signed-out state and URL on signOut so reload never loops", () => {
    const { env, storage, replaceUrl } = makeAuthEnv({ pathname: "/reviews", search: "" });
    const auth = createStudioAuth(BETTER_AUTH_OIDC, env);
    auth.signOut();
    expect(storage.getItem(SIGNED_OUT_KEY)).toBe("1");
    expect(replaceUrl).toHaveBeenCalledWith("/reviews?signed_out=1");
    expect(auth.planAutoSignIn?.()).toEqual({ action: "manual_sign_in", reason: "signed_out" });
  });
});

describe("Wave 15 unified shell chrome (initials, friendly store name, title, Shadow banner)", () => {
  it("computes initials cleanly from verified OIDC name claims and never falls back to SO", () => {
    expect(computeAccountInitials("Maya Wu")).toBe("MW");
    expect(computeAccountInitials("Maya Ann Wu")).toBe("MW");
    expect(computeAccountInitials("maya.wu@example.com")).toBe("MW");
    expect(computeAccountInitials("Maya")).toBe("MA");
    expect(computeAccountInitials("")).toBe("?");
    expect(initialsOf(DEFAULT_OPERATOR_NAME)).not.toBe("SO");

    const token = fakeJwt({ sub: "usr_1", name: "Maya Wu", store_id: STORE_A });
    expect(readJwtDisplayClaims(token)).toMatchObject({ name: "Maya Wu", store_id: STORE_A });
    expect(extractOidcDisplayName(readJwtDisplayClaims(token))).toBe("Maya Wu");
    expect(extractJwtStoreId(token)).toBe(STORE_A);

    expect(
      resolveOperatorDisplayName({ accessToken: token, sessionOperatorName: "Store operator" }),
    ).toBe("Maya Wu");
    expect(
      resolveOperatorDisplayName({ accessToken: "opaque-token", authOperatorName: "Alex Rivera" }),
    ).toBe("Alex Rivera");
    expect(
      resolveOperatorDisplayName({ accessToken: null, sessionOperatorName: "Store operator" }),
    ).toBe(DEFAULT_OPERATOR_NAME);
    expect(
      computeAccountInitials(
        resolveOperatorDisplayName({ accessToken: null, sessionOperatorName: "Store operator" }),
      ),
    ).not.toBe("SO");
  });

  it("resolves friendly store name from Console frame instead of raw Shopify handles or Connected store", () => {
    const multiStoreFrame = {
      ...FRAME_ANSWER,
      stores: [
        { id: STORE_A, name: "Fieldwork Goods", host: "shopify" as const },
        { id: STORE_B, name: "Northwind Ceramics", host: "archway" as const },
      ],
      apps: [
        {
          ...FRAME_ANSWER.apps[0],
          storeIds: [STORE_A, STORE_B],
        },
      ],
    };
    const rawShopifyTenant = {
      state: "verified" as const,
      tenantId: "t-1",
      store: {
        name: "fieldwork-goods.myshopify.com",
        domain: "fieldwork-goods.myshopify.com",
        timezone: "UTC",
      },
    };
    expect(
      resolveActiveStoreDisplay({
        consoleFrame: multiStoreFrame,
        tenant: rawShopifyTenant,
        tokenStoreId: STORE_B,
      }),
    ).toEqual({ name: "Northwind Ceramics", host: "archway" });

    expect(
      resolveActiveStoreDisplay({
        consoleFrame: FRAME_ANSWER,
        tenant: {
          state: "verifying",
          store: { name: "Connected store", domain: "", timezone: "UTC" },
        },
        tokenStoreId: null,
      }),
    ).toEqual({ name: "Fieldwork Goods", host: "shopify" });

    expect(
      resolveActiveStoreDisplay({
        consoleFrame: "loading",
        tenant: rawShopifyTenant,
        tokenStoreId: null,
      }),
    ).toEqual({ name: "fieldwork-goods.myshopify.com", host: "shopify" });
  });

  it("detects shadow mode from Console frame shadow flags", () => {
    const shadowStoreFrame = {
      ...FRAME_ANSWER,
      stores: [{ id: STORE_A, name: "Fieldwork Goods", host: "shopify" as const, shadow: true }],
    };
    expect(
      isShadowModeActive({
        sessionShadowMode: false,
        consoleFrame: shadowStoreFrame as never,
        storeId: STORE_A,
      }),
    ).toBe(true);
    expect(isShadowModeActive({ sessionShadowMode: false, consoleFrame: FRAME_ANSWER })).toBe(
      false,
    );
  });

  it("renders friendly store name, OIDC avatar initials MW, and amber Shadow banner in StudioApp", async () => {
    const token = fakeJwt({ sub: "usr_1", name: "Maya Wu", store_id: "store_1" });
    const auth: StudioAuth = {
      oidc: BETTER_AUTH_OIDC,
      status: () => "signed-in",
      subscribe: () => () => {},
      getAccessToken: () => token,
      getOperatorName: () => "Maya Wu",
      getStoreId: () => "store_1",
      markUnauthorized: vi.fn(),
      signIn: async () => "redirected",
      completeSignIn: async () => ({ ok: true, returnTo: "/" }),
      signOut: vi.fn(),
    };
    const fetchSpy = vi.fn<typeof fetch>(
      async () => new Response(JSON.stringify({ frame: FRAME_ANSWER })),
    );
    vi.stubGlobal("fetch", fetchSpy);
    const views = Object.fromEntries(
      ["overview", "reviews", "widgets", "collect", "cro", "catalog", "activity", "settings"].map(
        (route) => [route, StubView],
      ),
    ) as unknown as StudioViews;
    const session = parseStudioSession({
      mode: "live",
      shadowMode: true,
      consoleUrl: CONSOLE_URL,
      oidc: BETTER_AUTH_OIDC,
    });
    const container = mount(
      <StudioApp
        session={session}
        client={createSampleReviewsAdminClient()}
        views={views}
        auth={auth}
        initialLocation={{ route: "overview", tab: null, focus: false, embedded: false }}
      />,
    );
    await settle();
    expect(container.querySelector(".aui-frame__store-label")?.textContent).toContain(
      "Fieldwork Goods",
    );
    expect(container.querySelector("button.aui-frame__person")?.textContent).toBe("MW");
    expect(container.querySelector("[data-shadow-banner]")).not.toBeNull();
    expect(container.querySelector("[data-shadow-badge]")?.textContent).toContain("Shadow");
    expect(document.title).toBe("Archway Reviews");
  });
});

function makeRuntime(options: {
  readonly session?: Partial<StudioSession>;
  readonly location?: Partial<StudioLocation>;
}): StudioRuntime {
  return {
    client: {} as ReviewsAdminClient,
    session: sampleStudioSession(options.session),
    location: { route: "overview", tab: null, focus: false, embedded: false, ...options.location },
    navigate: vi.fn(),
    setTab: vi.fn(),
    setFocus: vi.fn(),
    notify: vi.fn(),
    confirmedSteps: new Set(),
    setStepConfirmed: vi.fn(),
    revision: 0,
    invalidate: vi.fn(),
  };
}

describe("Wave 15 /reviews default tab & formatted counts", () => {
  it("defaults to Decided (published) when Queue is 0 and published reviews exist", () => {
    expect(defaultReviewsTab({ pendingModeration: 0, publishedReviews: 1250 })).toBe("published");
    expect(defaultReviewsTab({ pendingModeration: 3, publishedReviews: 1250 })).toBe("queue");
    expect(defaultReviewsTab({ pendingModeration: 0, publishedReviews: 0 })).toBe("queue");
    expect(defaultReviewsTab(null)).toBe("queue");
    expect(formatCount(1250)).toBe("1,250");
    expect(formatCount(0)).toBe("0");
  });

  it("opens /reviews on Decided with Intl.NumberFormat tab counts when pending === 0 and published > 0", () => {
    const emptyQueueStatus: AdminSetupStatus = setupStatus({
      counts: {
        pendingModeration: 0,
        activeAlerts: 0,
        publishedReviews: 4820,
        decidedReviews: 5200,
        pendingQuestions: 12,
        productGroups: 0,
        runningExperiments: 0,
        outboundWebhooks: 0,
        retailTargets: 0,
      },
    });
    const preload = new Map<string, unknown>([
      [SETUP_STATUS_KEY, emptyQueueStatus],
      [
        decidedReviewsKey(INITIAL_DECIDED_FILTERS),
        { items: [], total: 4820, limit: 10, offset: 0 },
      ],
    ]);
    const html = renderToStaticMarkup(
      <StudioProvider
        runtime={makeRuntime({ location: { route: "reviews", tab: null } })}
        preload={preload}
      >
        <ReviewsView />
      </StudioProvider>,
    );
    expect(html).toContain('data-tab="published"');
    expect(html).toContain("4,820");
    expect(html).toContain("Published reviews");
    expect(html).toContain('data-tab-count="queue"');
    expect(html).toMatch(/data-tab-count="published"[^>]*>4,820</);
    expect(html).toContain('data-tab-count="qa"');

    // Explicit ?tab=queue overrides the smart default.
    const queuePreload = new Map<string, unknown>([
      [SETUP_STATUS_KEY, emptyQueueStatus],
      [moderationQueueKey(), []],
      [moderationAlertsKey(true), []],
    ]);
    const explicitQueue = renderToStaticMarkup(
      <StudioProvider
        runtime={makeRuntime({ location: { route: "reviews", tab: "queue" } })}
        preload={queuePreload}
      >
        <ReviewsView />
      </StudioProvider>,
    );
    expect(explicitQueue).toContain("All caught up.");
  });
});

describe("Wave 15 quiet Day-0 -> Active Overview lifecycle", () => {
  it("collapses Overview setup card when published reviews > 0 or shadow mode is active", () => {
    expect(shouldCollapseOverviewSetup({ publishedReviews: 0, shadowMode: false })).toBe(false);
    expect(shouldCollapseOverviewSetup({ publishedReviews: 1, shadowMode: false })).toBe(true);
    expect(shouldCollapseOverviewSetup({ publishedReviews: 0, shadowMode: true })).toBe(true);
  });

  it("shows expanded setup card on Day-0 (0 published, non-shadow) and quiet collapsible strip on active/shadow stores", () => {
    const day0Status: AdminSetupStatus = setupStatus({
      counts: {
        pendingModeration: 0,
        activeAlerts: 0,
        publishedReviews: 0,
        decidedReviews: 0,
        pendingQuestions: 0,
        productGroups: 0,
        runningExperiments: 0,
        outboundWebhooks: 0,
        retailTargets: 0,
      },
    });
    const day0Html = renderToStaticMarkup(
      <StudioProvider
        runtime={makeRuntime({ session: { mode: "live", shadowMode: false } })}
        preload={new Map([[SETUP_STATUS_KEY, day0Status]])}
      >
        <OverviewView />
      </StudioProvider>,
    );
    expect(day0Html).toContain("Finish setup");
    expect(day0Html).not.toContain("data-overview-setup-strip");

    // Shadow mode with 0 published reviews collapses into quiet strip.
    const shadowHtml = renderToStaticMarkup(
      <StudioProvider
        runtime={makeRuntime({ session: { mode: "live", shadowMode: true } })}
        preload={new Map([[SETUP_STATUS_KEY, day0Status]])}
      >
        <OverviewView />
      </StudioProvider>,
    );
    expect(shadowHtml).toContain("data-overview-setup-strip");
    expect(shadowHtml).toContain("View setup");
    expect(shadowHtml).not.toContain('role="progressbar"');

    // Active store with published reviews collapses and toggles open via "View setup".
    const activeStatus: AdminSetupStatus = setupStatus({
      counts: {
        pendingModeration: 0,
        activeAlerts: 0,
        publishedReviews: 2450,
        decidedReviews: 2450,
        pendingQuestions: 0,
        productGroups: 0,
        runningExperiments: 0,
        outboundWebhooks: 0,
        retailTargets: 0,
      },
    });
    const container = mount(
      <StudioProvider
        runtime={makeRuntime({ session: { mode: "live", shadowMode: false } })}
        preload={new Map([[SETUP_STATUS_KEY, activeStatus]])}
      >
        <OverviewView />
      </StudioProvider>,
    );
    expect(
      container.querySelector("[data-overview-setup-strip]")?.getAttribute("data-setup-collapsed"),
    ).toBe("true");
    expect(container.textContent).toContain("2,450 published reviews");
    expect(container.querySelector('[role="progressbar"]')).toBeNull();

    const toggle = container.querySelector<HTMLButtonElement>("[data-setup-toggle]");
    expect(toggle?.textContent).toContain("View setup");
    act(() => toggle?.click());
    expect(
      container.querySelector("[data-overview-setup-strip]")?.getAttribute("data-setup-collapsed"),
    ).toBe("false");
    expect(container.querySelector('[role="progressbar"]')).not.toBeNull();
    expect(toggle?.textContent).toContain("Hide setup");

    act(() => toggle?.click());
    expect(container.querySelector('[role="progressbar"]')).toBeNull();
  });
});
