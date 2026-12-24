import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { CANONICAL_API_ORIGIN } from "../../../extensions/checkout-ui-extension/src/CheckoutBlocks.ts";
import type { AdminSetupStatus, ReviewsAdminClient } from "../src/client.ts";
import {
  authorizeUrl,
  base64Url,
  createPkcePair,
  createStudioAuth,
  storeScopeHint,
  withoutNamedStore,
  type StudioAuthEnv,
} from "../src/studio/auth.ts";
import {
  bindTenant,
  NO_REFRESH_ERROR,
  recordRefresh,
  SETUP_STATUS_KEY,
  StudioProvider,
  type StudioRuntime,
} from "../src/studio/runtime.tsx";
import {
  buildStudioSession,
  createReviewsStudioHandler,
  MAX_MEDIA_PREVIEW_BYTES,
  MAX_MODERATION_QUEUE_BYTES,
  type StudioEnv,
} from "../src/studio/server.ts";
import {
  CHECKOUT_CANONICAL_API_ORIGIN,
  extensionApiBase,
  parseStudioSession,
  sampleStudioSession,
  type StudioOidcConfig,
  type StudioSession,
} from "../src/studio/session.ts";
import { authGate, SignInScreen } from "../src/studio/StudioApp.tsx";
import { ApplyApproval } from "../src/studio/ui.tsx";
import { CheckoutEditorGuide } from "../src/studio/views/CroView.tsx";
import { setupStatus } from "./setup-fixture.ts";

const ORIGIN = "https://studio.test";
const API = "https://api.example.test";
const ISSUER = "https://console.example.test";
const VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const OIDC_ENV = {
  REVIEWS_API_URL: API,
  CONSOLE_OIDC_ISSUER: ISSUER,
  CONSOLE_OIDC_CLIENT_ID: "reviews-studio",
  CONSOLE_OIDC_CLIENT_SECRET: "client-secret-should-never-leak",
};

const setupOf = (host: Partial<AdminSetupStatus["host"]>) =>
  ({
    status: "ready",
    data: {
      tenantId: "t-1",
      host: { kind: "shopify", shopDomain: null, storefrontBaseUrl: null, ...host },
    },
  }) as never;

function renderApproval(session: StudioSession, setupData?: unknown) {
  const runtime: StudioRuntime = {
    client: {} as ReviewsAdminClient,
    session,
    location: { route: "settings", tab: null, focus: false, embedded: false },
    navigate: vi.fn(),
    setTab: vi.fn(),
    setFocus: vi.fn(),
    notify: vi.fn(),
    confirmedSteps: new Set(),
    setStepConfirmed: vi.fn(),
    revision: 0,
    invalidate: vi.fn(),
  };
  const preload = new Map<string, unknown>(setupData ? [[SETUP_STATUS_KEY, setupData]] : undefined);
  return renderToStaticMarkup(
    <StudioProvider runtime={runtime} preload={preload}>
      <ApplyApproval summary="Apply" onApprove={vi.fn()} />
    </StudioProvider>,
  );
}

const approveDisabled = (html: string) =>
  /<button[^>]*disabled=""[^>]*>Approve and apply/.test(html);

const host = (shopDomain: string) =>
  setupStatus({ tenantId: "t-1", host: { kind: "shopify", shopDomain, storefrontBaseUrl: null } });

function proxyWith(body: Uint8Array<ArrayBuffer> | string, contentType = "image/png") {
  const fetchImpl = vi.fn<typeof fetch>(
    async () => new Response(body, { headers: { "content-type": contentType } }),
  );
  return createReviewsStudioHandler({ env: { REVIEWS_API_URL: API }, clientDir, fetchImpl });
}

let clientDir: string;
beforeAll(() => {
  clientDir = mkdtempSync(join(tmpdir(), "studio-r2-"));
  mkdirSync(join(clientDir, ".vite"), { recursive: true });
  mkdirSync(join(clientDir, "assets"), { recursive: true });
  writeFileSync(
    join(clientDir, ".vite", "manifest.json"),
    JSON.stringify({ "index.html": { file: "assets/app.js", isEntry: true } }),
  );
  writeFileSync(join(clientDir, "assets", "app.js"), "");
});

function tokenRequest(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`${ORIGIN}/api/auth/token`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: ORIGIN,
      "sec-fetch-site": "same-origin",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

const goodBody = {
  code: "auth-code-1",
  codeVerifier: VERIFIER,
  redirectUri: `${ORIGIN}/auth/callback`,
};

describe("P1 #1 Console OIDC session config", () => {
  it("exposes only the public OIDC fields, never a client secret", () => {
    const session = buildStudioSession(new URL(`${ORIGIN}/`), OIDC_ENV);
    expect(session.oidc).toEqual({
      issuer: ISSUER,
      clientId: "reviews-studio",
      audience: null,
      scopes: "openid profile",
    });
    expect(JSON.stringify(session)).not.toContain("client-secret-should-never-leak");
  });

  it("is null when unset, malformed, in sample mode, or inside Shopify", () => {
    const url = new URL(`${ORIGIN}/`);
    expect(buildStudioSession(url, { REVIEWS_API_URL: API }).oidc).toBeNull();
    expect(
      buildStudioSession(url, { ...OIDC_ENV, CONSOLE_OIDC_ISSUER: "http://console.example.test" })
        .oidc,
    ).toBeNull();
    expect(
      buildStudioSession(url, {
        ...OIDC_ENV,
        CONSOLE_OIDC_TOKEN_ENDPOINT: "https://elsewhere.example.test/token",
      }).oidc,
    ).toBeNull();
    expect(buildStudioSession(url, { ...OIDC_ENV, REVIEWS_API_URL: undefined }).oidc).toBeNull();
    const frame = new URL(`${ORIGIN}/?shop=a.myshopify.com&host=YWRtaW4uc2hvcGlmeS5jb20`);
    expect(buildStudioSession(frame, { ...OIDC_ENV, SHOPIFY_API_KEY: "k" }).oidc).toBeNull();
  });

  it("accepts localhost issuers for tests and keeps custom scopes and audience", () => {
    const session = buildStudioSession(new URL(`${ORIGIN}/`), {
      ...OIDC_ENV,
      CONSOLE_OIDC_ISSUER: "http://127.0.0.1:9000/",
      CONSOLE_OIDC_AUDIENCE: "https://api.reviews.archwayai.com",
      CONSOLE_OIDC_SCOPES: "openid reviews:admin",
    });
    expect(session.oidc).toEqual({
      issuer: "http://127.0.0.1:9000",
      clientId: "reviews-studio",
      audience: "https://api.reviews.archwayai.com",
      scopes: "openid reviews:admin",
    });
    expect(parseStudioSession(JSON.parse(JSON.stringify(session))).oidc).toEqual(session.oidc);
  });

  it("supports Better Auth authorize endpoint and RFC 8707 resource, failing closed on bad values", () => {
    const url = new URL(`${ORIGIN}/`);
    const session = buildStudioSession(url, {
      ...OIDC_ENV,
      CONSOLE_OIDC_AUTHORIZE_ENDPOINT: `${ISSUER}/api/auth/oauth2/authorize`,
      CONSOLE_OIDC_TOKEN_ENDPOINT: `${ISSUER}/api/auth/oauth2/token`,
      CONSOLE_OIDC_RESOURCE: "https://reviews.archwayai.com/api",
    });
    expect(session.oidc).toEqual({
      issuer: ISSUER,
      clientId: "reviews-studio",
      audience: null,
      scopes: "openid profile",
      authorizeEndpoint: `${ISSUER}/api/auth/oauth2/authorize`,
      resource: "https://reviews.archwayai.com/api",
    });
    expect(parseStudioSession(JSON.parse(JSON.stringify(session))).oidc).toEqual(session.oidc);
    expect(
      buildStudioSession(url, {
        ...OIDC_ENV,
        CONSOLE_OIDC_AUTHORIZE_ENDPOINT: "https://evil.example.test/api/auth/oauth2/authorize",
      }).oidc,
    ).toBeNull();
    expect(
      buildStudioSession(url, {
        ...OIDC_ENV,
        CONSOLE_OIDC_AUTHORIZE_ENDPOINT: `${ISSUER}/api/auth/oauth2/authorize?foo=bar`,
      }).oidc,
    ).toBeNull();
    expect(
      buildStudioSession(url, {
        ...OIDC_ENV,
        CONSOLE_OIDC_RESOURCE: "http://evil.example.test/api",
      }).oidc,
    ).toBeNull();
    expect(
      buildStudioSession(url, {
        ...OIDC_ENV,
        CONSOLE_OIDC_RESOURCE: "https://reviews.archwayai.com/api?bad=1",
      }).oidc,
    ).toBeNull();
  });

  it("serves /auth/callback as the Studio shell", async () => {
    const handler = createReviewsStudioHandler({ env: OIDC_ENV, clientDir });
    const res = await handler(new Request(`${ORIGIN}/auth/callback?code=x&state=y`));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
  });
});

function tokenSetup(upstream: () => Response | Promise<Response>, env: StudioEnv = OIDC_ENV) {
  const fetchImpl = vi.fn<typeof fetch>(async () => upstream());
  return { fetchImpl, handler: createReviewsStudioHandler({ env, clientDir, fetchImpl }) };
}

describe("P1 #1 POST /api/auth/token", () => {
  it("exchanges the code with the issuer's token endpoint and returns only the token", async () => {
    const { handler, fetchImpl } = tokenSetup(() =>
      Response.json({ access_token: "at-1", token_type: "Bearer", expires_in: 600, id_token: "x" }),
    );
    const res = await handler(tokenRequest(goodBody));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(await res.json()).toEqual({ accessToken: "at-1", expiresIn: 600 });
    const [target, init] = fetchImpl.mock.calls[0] ?? [];
    expect(String(target)).toBe(`${ISSUER}/oauth/token`);
    expect(init?.redirect).toBe("error");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    const form = new URLSearchParams(String(init?.body));
    expect(Object.fromEntries(form)).toEqual({
      grant_type: "authorization_code",
      code: "auth-code-1",
      redirect_uri: `${ORIGIN}/auth/callback`,
      client_id: "reviews-studio",
      code_verifier: VERIFIER,
    });
    expect(String(init?.body)).not.toContain("client-secret");
  });

  it("posts to a configured Better Auth token endpoint with the RFC 8707 resource indicator", async () => {
    const { handler, fetchImpl } = tokenSetup(
      () => Response.json({ access_token: "at-2", token_type: "Bearer", expires_in: 900 }),
      {
        ...OIDC_ENV,
        CONSOLE_OIDC_TOKEN_ENDPOINT: `${ISSUER}/api/auth/oauth2/token`,
        CONSOLE_OIDC_RESOURCE: "https://reviews.archwayai.com/api",
      },
    );
    const res = await handler(tokenRequest(goodBody));
    expect(res.status).toBe(200);
    const [target, init] = fetchImpl.mock.calls[0] ?? [];
    expect(String(target)).toBe(`${ISSUER}/api/auth/oauth2/token`);
    const form = new URLSearchParams(String(init?.body));
    expect(Object.fromEntries(form)).toEqual({
      grant_type: "authorization_code",
      code: "auth-code-1",
      redirect_uri: `${ORIGIN}/auth/callback`,
      client_id: "reviews-studio",
      code_verifier: VERIFIER,
      resource: "https://reviews.archwayai.com/api",
    });
  });

  it("is absent when OIDC is not configured", async () => {
    const { handler, fetchImpl } = tokenSetup(() => Response.json({}), {
      REVIEWS_API_URL: API,
    } as never);
    expect((await handler(tokenRequest(goodBody))).status).toBe(404);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("refuses cross-origin calls, a foreign redirect URI, and a malformed verifier", async () => {
    const { handler, fetchImpl } = tokenSetup(() => Response.json({ access_token: "at" }));
    const cross = tokenRequest(goodBody, {
      origin: "https://evil.example",
      "sec-fetch-site": "cross-site",
    });
    expect((await handler(cross)).status).toBe(403);
    const foreign = { ...goodBody, redirectUri: "https://evil.example/auth/callback" };
    expect(await (await handler(tokenRequest(foreign))).json()).toEqual({
      error: "redirect_uri_mismatch",
    });
    expect((await handler(tokenRequest({ ...goodBody, codeVerifier: "short" }))).status).toBe(400);
    expect((await handler(new Request(`${ORIGIN}/api/auth/token`))).status).toBe(405);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("does not relay upstream failures or oversized responses", async () => {
    const denied = tokenSetup(() => Response.json({ error: "invalid_grant" }, { status: 400 }));
    const res = await denied.handler(tokenRequest(goodBody));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "token_exchange_failed" });
    const huge = tokenSetup(() => new Response("x".repeat(64 * 1024 + 1)));
    expect((await huge.handler(tokenRequest(goodBody))).status).toBe(502);
    const offline = tokenSetup(() => Promise.reject(new Error("down")));
    expect((await offline.handler(tokenRequest(goodBody))).status).toBe(502);
  });
});

function memoryStorage(): StudioAuthEnv["storage"] & { readonly data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
  };
}

const OIDC: StudioOidcConfig = {
  issuer: ISSUER,
  clientId: "reviews-studio",
  audience: null,
  scopes: "openid profile",
};

const CONSOLE_OIDC: StudioOidcConfig = {
  ...OIDC,
  audience: "https://reviews.archwayai.com/api",
  authorizeEndpoint: `${ISSUER}/api/auth/oauth2/authorize`,
  resource: "https://reviews.archwayai.com/api",
};
const STORE_A = "6f2c3b1a-1111-4222-8333-944455556666";
const STORE_B = "7a3d4c2b-1111-4222-8333-944455556666";
const TOKEN_KEY = "archway-reviews-studio:access-token";

const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");

function consoleToken(storeId?: string): string {
  const claims = { sub: "u1", name: "Zoë Ünal", ...(storeId ? { store_id: storeId } : {}) };
  return `${part({ alg: "RS256" })}.${part(claims)}.signature`;
}

function signedInFor(storage: StudioAuthEnv["storage"], storeId?: string): void {
  storage?.setItem(
    TOKEN_KEY,
    JSON.stringify({ accessToken: consoleToken(storeId), expiresAt: 9e15 }),
  );
}

function authEnv(overrides: Partial<StudioAuthEnv> & { search?: string } = {}) {
  const storage = memoryStorage();
  const assign = vi.fn();
  const replace = vi.fn();
  const location = {
    origin: ORIGIN,
    pathname: "/reviews",
    search: overrides.search ?? "",
    hash: "",
    assign,
    replace,
  };
  let now = 1_000_000;
  const env: StudioAuthEnv = {
    storage,
    location,
    isTopLevel: () => true,
    crypto: globalThis.crypto,
    fetchImpl: vi.fn<typeof fetch>(async () =>
      Response.json({ accessToken: "at-1", expiresIn: 60 }),
    ),
    now: () => now,
    ...overrides,
  };
  return { env, storage, location, assign, replace, tick: (ms: number) => (now += ms) };
}

describe("P1 #1 browser PKCE sign-in", () => {
  it("derives the S256 challenge of RFC 7636 appendix B", async () => {
    const challenge = createHash("sha256").update(VERIFIER).digest("base64url");
    expect(challenge).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
    const pair = await createPkcePair(globalThis.crypto);
    expect(pair.codeVerifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(pair.codeChallenge).toBe(
      createHash("sha256").update(pair.codeVerifier).digest("base64url"),
    );
    expect(base64Url(new Uint8Array([251, 255]))).toBe("-_8");
  });

  it("builds the authorize URL with S256 and the Console store scope hint", () => {
    const hint = storeScopeHint("?store_id=6F2C3B1A-1111-4222-8333-944455556666");
    expect(hint).toBe("store:6f2c3b1a-1111-4222-8333-944455556666");
    expect(storeScopeHint("?store_id=not-a-uuid")).toBeNull();
    const url = new URL(
      authorizeUrl(
        { ...OIDC, audience: "reviews-api" },
        {
          redirectUri: `${ORIGIN}/auth/callback`,
          state: "s1",
          codeChallenge: "c1",
          storeScope: hint,
        },
      ),
    );
    expect(url.origin + url.pathname).toBe(`${ISSUER}/oauth/authorize`);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: "code",
      client_id: "reviews-studio",
      redirect_uri: `${ORIGIN}/auth/callback`,
      scope: "openid profile store:6f2c3b1a-1111-4222-8333-944455556666",
      state: "s1",
      code_challenge: "c1",
      code_challenge_method: "S256",
      audience: "reviews-api",
    });
  });

  it("names the store in its own parameter for a provider with resource indicators", async () => {
    const { env, assign } = authEnv({
      search: "?org_id=org_archwayai&store_id=6F2C3B1A-1111-4222-8333-944455556666",
    });
    expect(await createStudioAuth(CONSOLE_OIDC, env).signIn()).toBe("redirected");
    const url = new URL(String(assign.mock.calls[0]?.[0]));
    expect(url.origin + url.pathname).toBe(`${ISSUER}/api/auth/oauth2/authorize`);
    expect(url.searchParams.get("resource")).toBe("https://reviews.archwayai.com/api");
    expect(url.searchParams.get("audience")).toBeNull();
    expect(url.searchParams.get("scope")).toBe("openid profile");
    expect(url.searchParams.get("store_id")).toBe(STORE_A);
  });

  it("never redirects a framed Studio to the identity provider", async () => {
    const { env, assign } = authEnv({ isTopLevel: () => false });
    expect(await createStudioAuth(OIDC, env).signIn()).toBe("framed");
    expect(assign).not.toHaveBeenCalled();
  });

  it("round-trips through /auth/callback into a tab-scoped token", async () => {
    const { env, storage, location, assign, tick } = authEnv({ search: "?tab=queue" });
    const auth = createStudioAuth(OIDC, env);
    expect(auth.status()).toBe("signed-out");
    expect(await auth.signIn()).toBe("redirected");
    const authorize = new URL(String(assign.mock.calls[0]?.[0]));
    const state = authorize.searchParams.get("state") ?? "";
    location.pathname = "/auth/callback";
    location.search = `?code=c-1&state=${state}`;
    const result = await auth.completeSignIn();
    expect(result).toEqual({ ok: true, returnTo: "/reviews?tab=queue" });
    const [, init] = vi.mocked(env.fetchImpl).mock.calls[0] ?? [];
    const sent = JSON.parse(String(init?.body)) as Record<string, string>;
    expect(sent.code).toBe("c-1");
    expect(sent.redirectUri).toBe(`${ORIGIN}/auth/callback`);
    expect(authorize.searchParams.get("code_challenge")).toBe(
      createHash("sha256")
        .update(sent.codeVerifier ?? "")
        .digest("base64url"),
    );
    expect(auth.getAccessToken()).toBe("at-1");
    expect(auth.status()).toBe("signed-in");
    expect([...storage.data.keys()]).toEqual(["archway-reviews-studio:access-token"]);
    tick(60_000);
    expect(auth.getAccessToken()).toBeNull();
  });

  describe("when Console opens Studio for a store", () => {
    /** Signs in for the store in the address. Console answers with a token for `granted`. */
    async function signInWith(granted: string | undefined) {
      const setup = authEnv({
        search: `?store_id=${STORE_A}`,
        fetchImpl: vi.fn<typeof fetch>(async () =>
          Response.json({ accessToken: consoleToken(granted), expiresIn: 60 }),
        ),
      });
      const auth = createStudioAuth(CONSOLE_OIDC, setup.env);
      await auth.signIn({ replace: true });
      const authorize = new URL(String(setup.replace.mock.calls[0]?.[0]));
      expect(authorize.searchParams.get("store_id")).toBe(STORE_A);
      setup.location.pathname = "/auth/callback";
      setup.location.search = `?code=c-1&state=${authorize.searchParams.get("state") ?? ""}`;
      return { auth, result: await auth.completeSignIn() };
    }

    it("signs in for that store unless this tab already is", () => {
      const needs = (search: string, storeId?: string | null, oidc = CONSOLE_OIDC) => {
        const { env, storage } = authEnv({ search });
        if (storeId !== null) signedInFor(storage, storeId);
        return createStudioAuth(oidc, env).needsNamedStore();
      };
      expect(needs(`?store_id=${STORE_A}`, null)).toBe(true);
      expect(needs(`?store_id=${STORE_A}`, STORE_B)).toBe(true);
      expect(needs(`?store_id=${STORE_A}`, undefined)).toBe(true);
      expect(needs(`?store_id=${STORE_A.toUpperCase()}`, STORE_A)).toBe(false);
      expect(needs("", null)).toBe(false);
      expect(needs("?store_id=not-a-uuid", null)).toBe(false);
      expect(needs(`?store_id=${STORE_A}`, null, OIDC)).toBe(false);
    });

    it("keeps a token for the store it asked for", async () => {
      const { auth, result } = await signInWith(STORE_A);
      expect(result).toEqual({ ok: true, returnTo: "/reviews" });
      expect(auth.status()).toBe("signed-in");
    });

    it.each([
      ["another store", STORE_B],
      ["no store", undefined],
    ])("refuses a token for %s", async (_, granted) => {
      const { auth, result } = await signInWith(granted);
      expect(result).toMatchObject({ ok: false, reason: "store" });
      expect(auth.getAccessToken()).toBeNull();
    });

    it("leaves nothing in the address that would sign in again by itself", async () => {
      expect((await signInWith(undefined)).result.returnTo).toBe("/reviews");
      expect(
        withoutNamedStore(
          `https://studio.example/reviews?org_id=org&store_id=${STORE_A}&tab=new#x`,
        ),
      ).toBe("/reviews?tab=new#x");
    });

    it("does not fall back to the store it came from when sign-in fails", async () => {
      const { env, storage, location } = authEnv({ search: `?store_id=${STORE_A}` });
      signedInFor(storage, STORE_B);
      const auth = createStudioAuth(CONSOLE_OIDC, env);
      await auth.signIn({ replace: true });
      location.search = "?error=access_denied";
      expect((await auth.completeSignIn()).ok).toBe(false);
      expect(auth.status()).toBe("signed-out");
    });
  });

  it("rejects a callback whose state does not match", async () => {
    const { env, location } = authEnv();
    const auth = createStudioAuth(OIDC, env);
    await auth.signIn();
    location.search = "?code=c-1&state=forged";
    expect((await auth.completeSignIn()).ok).toBe(false);
    expect(env.fetchImpl).not.toHaveBeenCalled();
    expect(auth.getAccessToken()).toBeNull();
  });

  it("drops the token on a 401 and on sign-out", () => {
    const { env, storage } = authEnv();
    storage.setItem(
      "archway-reviews-studio:access-token",
      JSON.stringify({ accessToken: "at", expiresAt: 9e15 }),
    );
    const auth = createStudioAuth(OIDC, env);
    const listener = vi.fn();
    auth.subscribe(listener);
    expect(auth.status()).toBe("signed-in");
    auth.markUnauthorized();
    expect(auth.status()).toBe("unauthorized");
    expect(auth.getAccessToken()).toBeNull();
    auth.signOut();
    expect(auth.status()).toBe("signed-out");
    expect(listener).toHaveBeenCalledTimes(2);
  });
});

describe("P1 #1 sign-in gate", () => {
  const live = parseStudioSession({ mode: "live", oidc: OIDC });
  const gateway = parseStudioSession({ mode: "live" });

  it("asks for Console sign-in only in standalone live Studio", () => {
    expect(authGate(live, "signed-out")).toBe("sign-in");
    expect(authGate(live, "unauthorized")).toBe("sign-in");
    expect(authGate(live, "signed-in")).toBe("studio");
    expect(authGate(sampleStudioSession(), "signed-out")).toBe("studio");
    expect(authGate(gateway, "signed-out")).toBe("studio");
    expect(authGate(gateway, "unauthorized")).toBe("unauthenticated");
  });

  it("renders the Sign in with Archway Console screen", () => {
    const { env } = authEnv();
    const html = renderToStaticMarkup(
      <SignInScreen auth={createStudioAuth(OIDC, env)} failed="unfinished" />,
    );
    expect(html).toContain("Sign in with Archway Console");
    expect(html).toContain("data-sign-in-error");
  });

  it("says why a store did not open and leads to the other stores", () => {
    const html = renderToStaticMarkup(
      <SignInScreen auth={createStudioAuth(CONSOLE_OIDC, authEnv().env)} failed="store" />,
    );
    expect(html).toContain("open this store");
    // The plain sign-in would open whichever store Console has current.
    expect(html).not.toContain('data-sign-in=""');
    expect(html).toContain(`href="${new URL("/stores", ISSUER).href}"`);
  });
});

describe("P1 #2 live store identity", () => {
  it("never lets ?store= choose the live store", () => {
    const env = {
      REVIEWS_API_URL: API,
      REVIEWS_STORES_JSON: JSON.stringify([
        { name: "Other Store", domain: "other.example.com", timezone: "UTC" },
      ]),
    };
    const session = buildStudioSession(new URL(`${ORIGIN}/?store=other.example.com`), env);
    expect(session).toMatchObject({ storeName: "Connected store", storeDomain: "" });
    expect(session.stores).toEqual([{ name: "Connected store", domain: "", timezone: "UTC" }]);
    const sample = buildStudioSession(new URL(`${ORIGIN}/?store=other.example.com`), {
      REVIEWS_STORES_JSON: env.REVIEWS_STORES_JSON,
    });
    expect(sample.storeName).toBe("Fieldwork Goods");
    const parsed = parseStudioSession(JSON.parse(JSON.stringify(session)));
    expect(parsed).toMatchObject({ storeName: "Connected store", storeDomain: "", mode: "live" });
  });

  const standalone = parseStudioSession({ mode: "live" });
  const shopify = parseStudioSession({
    mode: "live",
    shopifyEmbedded: true,
    shopifyApiKey: "k",
    storeName: "A",
    storeDomain: "a.myshopify.com",
    timezone: "UTC",
  });

  it("derives the displayed store from the authenticated setup payload", () => {
    expect(bindTenant(standalone, { status: "loading" }).state).toBe("verifying");
    expect(bindTenant(standalone, setupOf({ shopDomain: "b.myshopify.com" }))).toEqual({
      state: "verified",
      tenantId: "t-1",
      store: { name: "b.myshopify.com", domain: "b.myshopify.com", timezone: "UTC" },
    });
    expect(
      bindTenant(standalone, setupOf({ storefrontBaseUrl: "https://shop.example.com/x" })).store
        .domain,
    ).toBe("shop.example.com");
    expect(bindTenant(sampleStudioSession(), { status: "loading" }).state).toBe("sample");
  });

  it("flags a Shopify frame whose authenticated tenant is another store", () => {
    expect(bindTenant(shopify, setupOf({ shopDomain: "a.myshopify.com" }))).toMatchObject({
      state: "verified",
      store: { name: "A" },
    });
    expect(bindTenant(shopify, setupOf({ shopDomain: "b.myshopify.com" }))).toMatchObject({
      state: "mismatch",
      expectedDomain: "a.myshopify.com",
    });
  });

  it("blocks approval until the store is confirmed and on a mismatch", () => {
    const verifying = renderApproval(standalone);
    expect(verifying).toContain('data-tenant-state="verifying"');
    expect(approveDisabled(verifying)).toBe(true);

    const verified = renderApproval(standalone, host("b.myshopify.com"));
    expect(verified).toMatch(/data-apply-domain=""[^>]*>b\.myshopify\.com</);
    expect(approveDisabled(verified)).toBe(false);

    const mismatch = renderApproval(shopify, host("b.myshopify.com"));
    expect(mismatch).toContain("Store mismatch: changes are blocked");
    expect(approveDisabled(mismatch)).toBe(true);

    expect(approveDisabled(renderApproval(sampleStudioSession()))).toBe(false);
  });
});

describe("P2 #1 and #3 BFF response limits", () => {
  const mediaPath = "/api/v1/admin/moderation/items/r1/media/m1";

  it("keeps the preview cap and sandbox headers on a trailing-slash media path", async () => {
    const big = new Uint8Array(3 * 1024 * 1024);
    const res = await proxyWith(big)(new Request(`${ORIGIN}${mediaPath}/`));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(res.headers.get("content-disposition")).toBe("inline");
    expect(MAX_MEDIA_PREVIEW_BYTES).toBe(50 * 1024 * 1024);
  });

  it("lets a full moderation queue through while ordinary JSON stays at 2 MiB", async () => {
    const queue = JSON.stringify({ items: ["界".repeat(1_200_000)] });
    expect(new TextEncoder().encode(queue).byteLength).toBeGreaterThan(2 * 1024 * 1024);
    const ok = await proxyWith(
      queue,
      "application/json",
    )(new Request(`${ORIGIN}/api/v1/admin/moderation/queue`));
    expect(ok.status).toBe(200);
    const slash = await proxyWith(
      queue,
      "application/json",
    )(new Request(`${ORIGIN}/api/v1/admin/moderation/queue/`));
    expect(slash.status).toBe(200);
    const other = await proxyWith(
      queue,
      "application/json",
    )(new Request(`${ORIGIN}/api/v1/admin/reviews`));
    expect(other.status).toBe(502);
    const tooBig = await proxyWith(new Uint8Array(MAX_MODERATION_QUEUE_BYTES + 1))(
      new Request(`${ORIGIN}/api/v1/admin/moderation/queue`),
    );
    expect(tooBig.status).toBe(502);
  });
});

describe("P2 #7 refresh failures are tracked per consumer", () => {
  it("one consumer's success never clears another consumer's stale state", () => {
    const down = new Error("down");
    let failures = recordRefresh(new Map(), "consumer-a", down);
    failures = recordRefresh(failures, "consumer-b", down);
    failures = recordRefresh(failures, "consumer-a", NO_REFRESH_ERROR);
    expect([...failures.keys()]).toEqual(["consumer-b"]);
  });

  it("keys refresh reports by mounted consumer, not by resource key", () => {
    const source = readFileSync(new URL("../src/studio/runtime.tsx", import.meta.url), "utf8");
    expect(source).toMatch(/const consumer = useId\(\);/);
    expect(source).not.toMatch(/report\?\.\(key,/);
  });
});

describe("P2 #16 checkout extension API origin", () => {
  it("mirrors the extension's canonical origin", () => {
    expect(CHECKOUT_CANONICAL_API_ORIGIN).toBe(CANONICAL_API_ORIGIN);
    expect(buildStudioSession(new URL(`${ORIGIN}/`), {}).checkoutAllowedOrigins).toEqual([
      CANONICAL_API_ORIGIN,
    ]);
    expect(
      buildStudioSession(new URL(`${ORIGIN}/`), {
        REVIEWS_CHECKOUT_ALLOWED_ORIGINS: "https://api.acme.example, http://evil.example",
      }).checkoutAllowedOrigins,
    ).toEqual(["https://api.acme.example"]);
  });

  it("warns and supplies the supported origin when the public API origin is not allowed", () => {
    expect(extensionApiBase("https://api.reviews.archwayai.com", [CANONICAL_API_ORIGIN])).toEqual({
      value: "https://api.reviews.archwayai.com",
      unsupportedOrigin: null,
    });
    expect(extensionApiBase("https://reviews.acme.example/api", [CANONICAL_API_ORIGIN])).toEqual({
      value: CANONICAL_API_ORIGIN,
      unsupportedOrigin: "https://reviews.acme.example",
    });
    const html = renderToStaticMarkup(
      <CheckoutEditorGuide
        publicApiUrl="https://reviews.acme.example"
        allowedOrigins={[CANONICAL_API_ORIGIN]}
      />,
    );
    expect(html).toContain("data-checkout-origin-warning");
    expect(html).toContain("allowedOrigins");
    expect(html).toContain(CANONICAL_API_ORIGIN);
  });
});
