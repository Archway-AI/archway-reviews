import { randomBytes, scryptSync } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { verifyAdminS2SRequest } from "../../../src/domain/s2s-auth.ts";
import {
  buildStudioSession,
  createReviewsStudioHandler,
  startReviewsStudioServer,
} from "../src/studio/server.ts";

const ORIGIN = "https://studio.example.test";
const TENANT = "3f1c2b8e-4d5a-4b6c-8d7e-9f0a1b2c3d4e";
const PASSWORD = "correct horse battery staple";
const HMAC_SECRET = "h".repeat(40);
const LOCAL = {
  REVIEWS_API_URL: "https://api.example.test/reviews",
  STUDIO_ADMIN_PASSWORD: PASSWORD,
  STUDIO_SESSION_SECRET: "s".repeat(32),
  ADMIN_HMAC_SECRET: HMAC_SECRET,
  STUDIO_DEFAULT_TENANT_ID: TENANT,
};
const OIDC = {
  REVIEWS_API_URL: "https://api.example.test",
  CONSOLE_OIDC_ISSUER: "https://id.example.test",
  CONSOLE_OIDC_CLIENT_ID: "studio-client",
};
const ARCHWAY_HEADERS = [
  "x-archway-tenant",
  "x-archway-actor",
  "x-archway-actor-kind",
  "x-archway-role",
  "x-archway-timestamp",
  "x-archway-nonce",
  "x-archway-admin-signature",
];

let clientDir: string;
beforeAll(() => {
  clientDir = mkdtempSync(join(tmpdir(), "studio-local-auth-"));
  mkdirSync(join(clientDir, ".vite"), { recursive: true });
  mkdirSync(join(clientDir, "assets"), { recursive: true });
  writeFileSync(
    join(clientDir, ".vite", "manifest.json"),
    JSON.stringify({ "index.html": { file: "assets/index.js", isEntry: true } }),
  );
  writeFileSync(join(clientDir, "assets", "index.js"), "");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

interface Sent {
  readonly url: URL;
  readonly method: string;
  readonly headers: Headers;
  readonly body: Uint8Array;
}

function upstream(respond: () => Response = () => Response.json({ ok: true })) {
  const sent: Sent[] = [];
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const body = init?.body;
    sent.push({
      url: new URL(String(input)),
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body:
        body instanceof Uint8Array
          ? body
          : typeof body === "string"
            ? new TextEncoder().encode(body)
            : new Uint8Array(),
    });
    return respond();
  });
  return { sent, fetchImpl };
}

/** A Studio whose API, unless a test brings its own, accepts every call. */
function studio(env: Record<string, string>, fetchImpl: typeof fetch = upstream().fetchImpl) {
  return createReviewsStudioHandler({ env, clientDir, fetchImpl });
}

type Handler = ReturnType<typeof studio>;

const call = (h: Handler, path: string, init?: RequestInit, origin = ORIGIN) =>
  h(new Request(`${origin}${path}`, init));

const login = (
  h: Handler,
  password = PASSWORD,
  headers: Record<string, string> = {},
  origin = ORIGIN,
) =>
  call(
    h,
    "/api/auth/local/login",
    {
      method: "POST",
      headers: { origin, "content-type": "application/json", ...headers },
      body: JSON.stringify({ password }),
    },
    origin,
  );

/** The `name=value` pair the browser sends back. */
function cookieFrom(response: Response): string {
  const header = response.headers.get("set-cookie") ?? "";
  return header.split(";")[0] ?? "";
}

async function signedInCookie(h: Handler, password = PASSWORD): Promise<string> {
  const response = await login(h, password);
  expect(response.status).toBe(200);
  return cookieFrom(response);
}

const sameOriginFetch = (cookie: string) => ({ cookie, "sec-fetch-site": "same-origin" });

function verify(sent: Sent) {
  return verifyAdminS2SRequest({
    secret: HMAC_SECRET,
    tenantId: sent.headers.get("x-archway-tenant"),
    actorId: sent.headers.get("x-archway-actor"),
    actorKind: sent.headers.get("x-archway-actor-kind"),
    role: sent.headers.get("x-archway-role"),
    signature: sent.headers.get("x-archway-admin-signature") ?? "",
    timestamp: Number(sent.headers.get("x-archway-timestamp")),
    nonce: sent.headers.get("x-archway-nonce") ?? undefined,
    method: sent.method,
    pathnameAndQuery: sent.url.pathname + sent.url.search,
    rawBody: sent.body,
    now: new Date(),
  });
}

const archwayHeadersOf = (sent: Sent) => ARCHWAY_HEADERS.filter((name) => sent.headers.has(name));

describe("local admin sign-in", () => {
  it("sets a signed HttpOnly session cookie for the right password", async () => {
    const response = await login(studio(LOCAL));
    expect(response.status).toBe(200);
    const attributes = (response.headers.get("set-cookie") ?? "").split("; ");
    expect(attributes[0]).toMatch(/^reviews_studio_session=v1\.\d+\.[A-Za-z0-9_-]{43}$/);
    expect(attributes).toEqual(
      expect.arrayContaining(["HttpOnly", "SameSite=Lax", "Path=/", "Secure", "Max-Age=43200"]),
    );
    const expires = attributes.find((a) => a.startsWith("Expires="))?.slice("Expires=".length);
    expect(Date.parse(expires ?? "") - Date.now()).toBeGreaterThan(11.9 * 3600_000);
    expect(Date.parse(expires ?? "") - Date.now()).toBeLessThanOrEqual(12 * 3600_000);
  });

  it("drops Secure over plain http and scopes the cookie to a trusted mount path", async () => {
    const http = await login(studio(LOCAL), PASSWORD, {}, "http://studio.example.test");
    expect(http.status).toBe(200);
    expect(http.headers.get("set-cookie")).not.toContain("Secure");

    const mounted = await login(studio({ ...LOCAL, STUDIO_TRUST_PROXY: "true" }), PASSWORD, {
      "x-forwarded-prefix": "/modules/reviews",
    });
    expect(mounted.headers.get("set-cookie")).toContain("Path=/modules/reviews;");
  });

  it("accepts a password checked against an scrypt hash", async () => {
    const salt = randomBytes(16);
    const hash = scryptSync(PASSWORD, salt, 32, { N: 16384, r: 8, p: 1 });
    const env = {
      ...LOCAL,
      STUDIO_ADMIN_PASSWORD: "",
      STUDIO_ADMIN_PASSWORD_HASH: [
        "scrypt",
        16384,
        8,
        1,
        salt.toString("base64url"),
        hash.toString("base64url"),
      ].join("$"),
    };
    expect((await login(studio(env))).status).toBe(200);
    expect((await login(studio(env), "wrong password!")).status).toBe(401);
  });

  it("refuses a wrong password without a cookie", async () => {
    const response = await login(studio(LOCAL), "not the password");
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "invalid_password" });
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("limits tries per address", async () => {
    const h = studio(LOCAL);
    for (let i = 0; i < 10; i++) expect((await login(h, "guess-" + i)).status).toBe(401);
    const limited = await login(h);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("refuses a cross-site login, a non-JSON body and an oversized body", async () => {
    const h = studio(LOCAL);
    expect((await login(h, PASSWORD, { origin: "https://evil.example" })).status).toBe(403);
    expect((await login(h, PASSWORD, { "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await login(h, PASSWORD, { "content-type": "text/plain" })).status).toBe(415);
    const big = await call(h, "/api/auth/local/login", {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ password: "x".repeat(5000) }),
    });
    expect(big.status).toBe(413);
  });

  it("logs out by expiring the cookie, same-origin only", async () => {
    const h = studio(LOCAL);
    const cookie = await signedInCookie(h);
    const crossSite = await call(h, "/api/auth/local/logout", {
      method: "POST",
      headers: { cookie, origin: "https://evil.example" },
    });
    expect(crossSite.status).toBe(403);
    const response = await call(h, "/api/auth/local/logout", {
      method: "POST",
      headers: { cookie, origin: ORIGIN },
    });
    expect(response.status).toBe(200);
    const header = response.headers.get("set-cookie") ?? "";
    expect(header).toMatch(/^reviews_studio_session=;/);
    expect(header).toContain("Max-Age=0");
    expect(header).toContain("Path=/");
  });

  it("refuses to sign in when the API rejects Studio's admin signature", async () => {
    const { sent, fetchImpl } = upstream(() =>
      Response.json({ error: "unauthorized" }, { status: 401 }),
    );
    const response = await login(studio(LOCAL, fetchImpl));
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "api_secret_mismatch" });
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.method).toBe("GET");
    expect(sent[0]?.url.pathname).toBe("/reviews/v1/admin/setup");
    expect(verify(sent[0]!)).toEqual({
      tenantId: TENANT,
      actor: { kind: "person", id: sent[0]?.headers.get("x-archway-actor"), role: "lead" },
    });
  });

  it("signs in when the API accepts the signature or cannot be reached", async () => {
    const ok = upstream();
    expect((await login(studio(LOCAL, ok.fetchImpl))).status).toBe(200);
    expect(ok.sent).toHaveLength(1);
    const down = vi.fn<typeof fetch>(async () => {
      throw new TypeError("fetch failed");
    });
    expect((await login(studio(LOCAL, down))).status).toBe(200);
    const wrong = upstream(() => Response.json({ error: "unauthorized" }, { status: 401 }));
    expect((await login(studio(LOCAL, wrong.fetchImpl), "not the password")).status).toBe(401);
    expect(wrong.sent).toHaveLength(0);
  });

  it("marks the cookie Secure behind a TLS proxy when STUDIO_PUBLIC_ORIGIN is https", async () => {
    const env = { ...LOCAL, STUDIO_PUBLIC_ORIGIN: "https://reviews.acme.example" };
    const proxied = await login(studio(env), PASSWORD, {}, "http://studio.example.test");
    expect(proxied.status).toBe(200);
    expect(proxied.headers.get("set-cookie")).toContain("; Secure");
  });

  it("ends every signed-in session at logout, the copies of the cookie included", async () => {
    const env = { ...LOCAL };
    const { sent, fetchImpl } = upstream();
    const h = studio(env, fetchImpl);
    const cookie = await signedInCookie(h);
    const other = await signedInCookie(h);
    const signedIn = async (c: string) =>
      (await (await call(h, "/api/session", { headers: { cookie: c } })).json()).signedIn;
    expect(await signedIn(cookie)).toBe(true);
    const out = await call(h, "/api/auth/local/logout", {
      method: "POST",
      headers: { cookie, origin: ORIGIN },
    });
    expect(out.status).toBe(200);
    expect(await signedIn(cookie)).toBe(false);
    expect(await signedIn(other)).toBe(false);
    sent.length = 0;
    await call(h, "/api/v1/admin/moderation/queue", { headers: sameOriginFetch(cookie) });
    expect(archwayHeadersOf(sent[0]!)).toEqual([]);

    const fresh = await signedInCookie(h);
    expect(await signedIn(fresh)).toBe(true);
  });

  it("does not exist when local mode is off or incomplete", async () => {
    const incomplete = [
      {},
      { ...LOCAL, REVIEWS_API_URL: "" },
      { ...LOCAL, STUDIO_SESSION_SECRET: "too short" },
      { ...LOCAL, ADMIN_HMAC_SECRET: "h".repeat(31) },
      { ...LOCAL, STUDIO_DEFAULT_TENANT_ID: "store-1" },
      { ...LOCAL, STUDIO_ADMIN_PASSWORD: "short" },
      { ...LOCAL, STUDIO_ADMIN_PASSWORD: "", STUDIO_ADMIN_PASSWORD_HASH: "scrypt$1$1$1$a$b" },
      {
        ...LOCAL,
        STUDIO_ADMIN_PASSWORD_HASH:
          "scrypt$16384$8$1$c2FsdHNhbHRzYWx0c2FsdA$aGFzaGhhc2hoYXNoaGFzaGhhc2hoYXNoaGFzaGhhc2g",
      },
    ];
    for (const env of incomplete) {
      const h = studio(env);
      expect((await login(h)).status, JSON.stringify(Object.keys(env))).toBe(404);
      expect(
        (await call(h, "/api/auth/local/logout", { method: "POST", headers: { origin: ORIGIN } }))
          .status,
      ).toBe(404);
      const session = await (await call(h, "/api/session")).json();
      expect(session.authMode).not.toBe("local");
      expect(session.signedIn).toBe(false);
    }
  });
});

describe("the session reports local mode", () => {
  it("says whether this request is signed in, in /api/session and the page", async () => {
    const h = studio(LOCAL);
    const cookie = await signedInCookie(h);
    expect(await (await call(h, "/api/session")).json()).toMatchObject({
      authMode: "local",
      signedIn: false,
      oidc: null,
    });
    expect(await (await call(h, "/api/session", { headers: { cookie } })).json()).toMatchObject({
      authMode: "local",
      signedIn: true,
    });
    const html = await (await call(h, "/reviews", { headers: { cookie } })).text();
    const boot = JSON.parse(
      /<script type="application\/json" id="reviews-studio-boot">(.*?)<\/script>/.exec(html)?.[1] ??
        "{}",
    );
    expect(boot).toMatchObject({ authMode: "local", signedIn: true });
    expect(html).not.toContain(HMAC_SECRET);
    expect(html).not.toContain(PASSWORD);
  });

  it("wins over OIDC when both are configured", async () => {
    const h = studio({ ...OIDC, ...LOCAL }, upstream().fetchImpl);
    const session = await (await call(h, "/api/session")).json();
    expect(session).toMatchObject({ authMode: "local", oidc: null });
    const token = await call(h, "/api/auth/token", {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      body: "{}",
    });
    expect(token.status).toBe(404);
  });
});

describe("cookie-authenticated proxy calls", () => {
  it("signs a plain-http GET by its same-origin Referer, and never a write without Origin", async () => {
    const lan = "http://192.168.1.20:4420";
    const { sent, fetchImpl } = upstream();
    const h = studio(LOCAL, fetchImpl);
    const cookie = cookieFrom(await login(h, PASSWORD, {}, lan));
    sent.length = 0;
    const read = (referer: string) =>
      call(h, "/api/v1/admin/moderation/queue", { headers: { cookie, referer } }, lan);
    await read(`${lan}/reviews`);
    await read("http://evil.example/reviews");
    await call(
      h,
      "/api/v1/admin/reviews/r1/replies",
      {
        method: "POST",
        headers: { cookie, referer: `${lan}/reviews`, "content-type": "application/json" },
        body: "{}",
      },
      lan,
    );
    expect(sent).toHaveLength(2);
    expect(verify(sent[0]!)).not.toBeNull();
    expect(archwayHeadersOf(sent[1]!)).toEqual([]);
  });

  it("signs the exact upstream method, path, query and body with the admin HMAC", async () => {
    const { sent, fetchImpl } = upstream();
    const h = studio(LOCAL, fetchImpl);
    const cookie = await signedInCookie(h);
    sent.length = 0;
    const body = JSON.stringify({ body: "Thanks for the kind words, café crew" });
    const response = await call(h, "/api/v1/admin/reviews/r1/replies?notify=1&x=%20y", {
      method: "POST",
      headers: { cookie, origin: ORIGIN, "content-type": "application/json" },
      body,
    });
    expect(response.status).toBe(200);
    const [post] = sent;
    expect(post?.url.pathname).toBe("/reviews/v1/admin/reviews/r1/replies");
    expect(post?.headers.get("x-archway-actor-kind")).toBe("person");
    expect(post?.headers.get("x-archway-role")).toBe("lead");
    expect(post?.headers.get("x-archway-nonce")).toMatch(/^[A-Za-z0-9_-]{16,128}$/);
    expect(post?.headers.get("cookie")).toBeNull();
    expect(new TextDecoder().decode(post?.body)).toBe(body);
    expect(verify(post!)).toEqual({
      tenantId: TENANT,
      actor: { kind: "person", id: post?.headers.get("x-archway-actor"), role: "lead" },
    });
    expect(verify({ ...post!, body: new TextEncoder().encode(body + " ") })).toBeNull();
    expect(verify({ ...post!, url: new URL(post!.url.href.replace("x=", "y=")) })).toBeNull();

    await call(h, "/api/v1/admin/moderation/queue?limit=5", { headers: sameOriginFetch(cookie) });
    const get = sent[1]!;
    expect(get.method).toBe("GET");
    expect(get.url.search).toBe("?limit=5");
    expect(verify(get)).not.toBeNull();
    expect(get.headers.get("x-archway-nonce")).not.toBe(post?.headers.get("x-archway-nonce"));
  });

  it("forwards the caller's own Bearer and attaches no signature", async () => {
    const { sent, fetchImpl } = upstream();
    const h = studio(LOCAL, fetchImpl);
    const cookie = await signedInCookie(h);
    sent.length = 0;
    await call(h, "/api/v1/admin/moderation/queue", {
      headers: { ...sameOriginFetch(cookie), authorization: "Bearer mine" },
    });
    expect(sent[0]?.headers.get("authorization")).toBe("Bearer mine");
    expect(archwayHeadersOf(sent[0]!)).toEqual([]);
  });

  it("attaches nothing when local mode is off, even for a cookie another Studio signed", async () => {
    const cookie = await signedInCookie(studio(LOCAL));
    const { sent, fetchImpl } = upstream();
    const off = studio({ REVIEWS_API_URL: LOCAL.REVIEWS_API_URL }, fetchImpl);
    await call(off, "/api/v1/admin/moderation/queue", { headers: sameOriginFetch(cookie) });
    await call(off, "/api/v1/admin/reviews/r1/replies", {
      method: "POST",
      headers: { cookie, origin: ORIGIN, "content-type": "application/json" },
      body: "{}",
    });
    expect(sent).toHaveLength(2);
    for (const request of sent) {
      expect(archwayHeadersOf(request)).toEqual([]);
      expect(request.headers.get("authorization")).toBeNull();
    }
  });

  it("does not sign for a tampered, foreign or expired cookie", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-01T08:00:00Z"));
    const { sent, fetchImpl } = upstream();
    const h = studio(LOCAL, fetchImpl);
    const cookie = await signedInCookie(h);
    const flipped = cookie.slice(0, -1) + (cookie.endsWith("A") ? "B" : "A");
    const otherSecret = await signedInCookie(
      studio({ ...LOCAL, STUDIO_SESSION_SECRET: "t".repeat(32) }),
    );
    const otherPassword = await signedInCookie(
      studio({ ...LOCAL, STUDIO_ADMIN_PASSWORD: "another long password" }),
      "another long password",
    );
    const laterExpiry = cookie.replace(/\.(\d+)\./, (_, exp) => `.${Number(exp) + 3600}.`);
    sent.length = 0;
    for (const bad of [flipped, otherSecret, otherPassword, laterExpiry]) {
      await call(h, "/api/v1/admin/moderation/queue", { headers: sameOriginFetch(bad) });
      const session = await (await call(h, "/api/session", { headers: { cookie: bad } })).json();
      expect(session.signedIn).toBe(false);
    }
    vi.setSystemTime(new Date("2026-06-01T20:00:01Z"));
    await call(h, "/api/v1/admin/moderation/queue", { headers: sameOriginFetch(cookie) });
    expect(sent).toHaveLength(5);
    for (const request of sent) expect(archwayHeadersOf(request)).toEqual([]);
  });

  it("refuses cross-site writes and does not sign cross-site reads", async () => {
    const { sent, fetchImpl } = upstream();
    const h = studio(LOCAL, fetchImpl);
    const cookie = await signedInCookie(h);
    sent.length = 0;
    const write = await call(h, "/api/v1/admin/reviews/r1/replies", {
      method: "POST",
      headers: { cookie, origin: "https://evil.example", "content-type": "application/json" },
      body: "{}",
    });
    expect(write.status).toBe(403);
    expect(sent).toHaveLength(0);

    await call(h, "/api/v1/admin/moderation/queue", {
      headers: { cookie, "sec-fetch-site": "cross-site" },
    });
    await call(h, "/api/v1/admin/moderation/queue", { headers: { cookie } });
    expect(sent).toHaveLength(2);
    for (const request of sent) expect(archwayHeadersOf(request)).toEqual([]);
  });
});

/** An API that answers after `ms`, unless the Studio gives up first. */
const answersAfter = (ms: number) =>
  vi.fn<typeof fetch>(
    (_url, init) =>
      new Promise((resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        setTimeout(() => resolve(Response.json({ ok: true }, { status: 201 })), ms);
      }),
  );

const scopes = (env: Record<string, string>) =>
  buildStudioSession(new URL(`${ORIGIN}/`), { ...OIDC, ...env }).oidc?.scopes;

/** Runs a code exchange and returns what the provider and the browser each saw. */
const exchange = async (env: Record<string, string>) => {
  const { sent, fetchImpl } = upstream(() =>
    Response.json({ access_token: "at", token_type: "Bearer", expires_in: 300 }),
  );
  const h = studio({ ...OIDC, ...env }, fetchImpl);
  const response = await call(h, "/api/auth/token", {
    method: "POST",
    headers: { origin: ORIGIN, "content-type": "application/json" },
    body: JSON.stringify({
      code: "code-1",
      codeVerifier: "v".repeat(43),
      redirectUri: `${ORIGIN}/auth/callback`,
    }),
  });
  expect(response.status).toBe(200);
  const session = await (await call(h, "/api/session")).text();
  const page = await (await call(h, "/reviews")).text();
  return {
    form: new URLSearchParams(new TextDecoder().decode(sent[0]?.body)),
    session,
    page,
    token: await response.text(),
  };
};

const sessionFor = (env: Record<string, string>) => buildStudioSession(new URL(`${ORIGIN}/`), env);

/** An API call through a Studio whose API answers after `ms`. Needs fake timers. */
const statusOf = async (path: string, method: string, ms: number) => {
  const h = studio({ REVIEWS_API_URL: "https://api.example.test" }, answersAfter(ms));
  const response = call(h, `/api/v1/admin/${path}`, {
    method,
    headers: { authorization: "Bearer mine" },
    ...(method === "GET" ? {} : { body: "{}" }),
  });
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  return (await response).status;
};

async function serve(env: Record<string, string>, fetchImpl: typeof fetch) {
  const server = startReviewsStudioServer({ env, clientDir, fetchImpl, port: 0 });
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const { port } = server.address() as AddressInfo;
  const send = (path: string, method: string, headers: Record<string, string>, body?: string) =>
    new Promise<{ status: number; headers: Record<string, string | string[] | undefined> }>(
      (resolve, reject) => {
        let responded: {
          status: number;
          headers: Record<string, string | string[] | undefined>;
        } | null = null;
        let settled = false;
        const finish = (value: {
          status: number;
          headers: Record<string, string | string[] | undefined>;
        }) => {
          if (settled) return;
          settled = true;
          resolve(value);
        };
        const req = httpRequest({ host: "127.0.0.1", port, path, method, headers }, (res) => {
          responded = { status: res.statusCode ?? 0, headers: res.headers };
          res.resume();
          res.on("end", () => finish(responded!));
          res.on("close", () => finish(responded!));
        });
        req.on("error", (err) => {
          // A server rejecting an oversized body with 413 + Connection: close can reset the write
          // side before the client finishes draining a multi-MiB buffer over loopback.
          if (responded) {
            finish(responded);
            return;
          }
          if (!settled) {
            settled = true;
            reject(err);
          }
        });
        req.end(body);
      },
    );
  return { send, close: () => new Promise((resolve) => server.close(resolve)) };
}

describe("standard OIDC options", () => {
  it("defaults scopes by provider kind and lets STUDIO_OIDC_SCOPES win", () => {
    expect(scopes({})).toBe("profile");
    expect(scopes({ STUDIO_OIDC_STANDARD: "true" })).toBe("openid profile");
    expect(scopes({ STUDIO_OIDC_STANDARD: "true", CONSOLE_OIDC_SCOPES: "profile email" })).toBe(
      "profile email",
    );
    expect(
      scopes({ CONSOLE_OIDC_SCOPES: "profile email", STUDIO_OIDC_SCOPES: "openid offline_access" }),
    ).toBe("openid offline_access");
    expect(buildStudioSession(new URL(`${ORIGIN}/`), OIDC).authMode).toBe("console");
  });

  it("sends a confidential client secret on the token exchange only", async () => {
    const secret = "confidential-client-secret-value";
    const withSecret = await exchange({ STUDIO_OIDC_CLIENT_SECRET: secret });
    expect(withSecret.form.get("client_secret")).toBe(secret);
    expect(withSecret.form.get("client_id")).toBe("studio-client");
    for (const leak of [withSecret.session, withSecret.page, withSecret.token])
      expect(leak).not.toContain(secret);
    expect((await exchange({})).form.has("client_secret")).toBe(false);
  });
});

describe("deployment flags", () => {
  it("reads billing, brand, support and integration settings", () => {
    expect(sessionFor({})).toMatchObject({
      billingEnabled: true,
      brandName: "Archway Reviews",
      supportUrl: null,
      archwayIntegrationsEnabled: false,
    });
    expect(sessionFor({ STUDIO_BILLING_ENABLED: "false" }).billingEnabled).toBe(false);
    expect(sessionFor({ BILLING_MODE: "disabled" }).billingEnabled).toBe(false);
    expect(sessionFor({ STUDIO_ENABLE_ARCHWAY_INTEGRATIONS: "true" })).toMatchObject({
      archwayIntegrationsEnabled: true,
    });
    expect(
      sessionFor({
        STUDIO_BRAND_NAME: "Acme Reviews",
        STUDIO_SUPPORT_URL: "mailto:help@acme.example",
      }),
    ).toMatchObject({ brandName: "Acme Reviews", supportUrl: "mailto:help@acme.example" });
    expect(sessionFor({ STUDIO_SUPPORT_URL: "javascript:alert(1)" }).supportUrl).toBeNull();
  });

  it("puts the escaped brand name in the page title", async () => {
    const html = await (
      await call(studio({ STUDIO_BRAND_NAME: "Acme <Reviews> & Co" }), "/reviews")
    ).text();
    expect(html).toContain("<title>Acme &#60;Reviews&#62; &#38; Co</title>");
    expect(await (await call(studio({}), "/reviews")).text()).toContain(
      "<title>Archway Reviews</title>",
    );
  });

  it("lets a self-hosted public API origin into each unset extension list", () => {
    const own = "https://reviews.acme.example";
    expect(sessionFor({ REVIEWS_PUBLIC_API_URL: `${own}/api` })).toMatchObject({
      checkoutAllowedOrigins: [own],
      customerAccountAllowedOrigins: [own],
    });
    expect(
      sessionFor({
        REVIEWS_PUBLIC_API_URL: `${own}/api`,
        REVIEWS_CHECKOUT_ALLOWED_ORIGINS: "https://api.other.example",
      }),
    ).toMatchObject({
      checkoutAllowedOrigins: ["https://api.other.example"],
      customerAccountAllowedOrigins: [own],
    });
    // No hosted default: with nothing configured, the stock extensions accept any public HTTPS API.
    expect(sessionFor({})).toMatchObject({
      checkoutAllowedOrigins: [],
      customerAccountAllowedOrigins: [],
    });
  });
});

describe("BFF proxy fixes", () => {
  it("caps the opt-out import at 12 MiB like the other imports", async () => {
    const { sent, fetchImpl } = upstream();
    const h = studio({ REVIEWS_API_URL: "https://api.example.test" }, fetchImpl);
    const post = (path: string) =>
      call(h, `/api/v1/admin/${path}`, {
        method: "POST",
        headers: { authorization: "Bearer mine", "content-type": "text/csv" },
        body: "e".repeat(3 * 1024 * 1024),
      });
    expect((await post("imports/opt-outs")).status).toBe(200);
    expect((await post("reviews/r1/affiliation")).status).toBe(413);
    expect(sent).toHaveLength(1);
  });

  it("streams a CSV export past 16 MiB as a download while other reads stay at 2 MiB", async () => {
    const row = 'r-0001,mug,5,"Sturdy, holds heat"\r\n';
    const rows = Math.ceil((17 * 1024 * 1024) / row.length);
    const csv = "review_id,product_id,rating,body\r\n" + row.repeat(rows);
    const { fetchImpl } = upstream(
      () =>
        new Response(csv, {
          headers: {
            "content-type": "text/csv; charset=utf-8",
            "content-length": String(Buffer.byteLength(csv)),
          },
        }),
    );
    const h = studio({ REVIEWS_API_URL: "https://api.example.test" }, fetchImpl);
    const get = (path: string) =>
      call(h, `/api/v1/admin/${path}`, { headers: { authorization: "Bearer mine" } });
    const exported = await get("reviews?export=csv&state=published");
    expect(exported.status).toBe(200);
    expect(exported.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(exported.headers.get("content-disposition")).toBe(
      'attachment; filename="reviews-export.csv"',
    );
    expect(exported.headers.get("cache-control")).toContain("no-store");
    const text = await exported.text();
    expect(text.length).toBeGreaterThan(16 * 1024 * 1024);
    expect(text).toBe(csv);
    expect((await get("reviews?state=published")).status).toBe(502);
    expect((await get("reviews?export=json")).status).toBe(502);
  });

  it("keeps a failed CSV export's error body as JSON", async () => {
    const { fetchImpl } = upstream(() =>
      Response.json({ error: "actor_not_allowed" }, { status: 403 }),
    );
    const h = studio({ REVIEWS_API_URL: "https://api.example.test" }, fetchImpl);
    const refused = await call(h, "/api/v1/admin/reviews?export=csv", {
      headers: { authorization: "Bearer mine" },
    });
    expect(refused.status).toBe(403);
    expect(refused.headers.get("content-disposition")).toBeNull();
    expect(await refused.json()).toEqual({ error: "actor_not_allowed" });
  });

  it("waits 90 seconds for imports, the experiment rollup, media previews and CSV exports", async () => {
    vi.useFakeTimers();
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), ms);
      return controller.signal;
    });
    for (const [path, method] of [
      ["imports/preview", "POST"],
      ["imports/opt-outs", "POST"],
      ["imports/jobs/j1", "GET"],
      ["qa/imports/yotpo/apply", "POST"],
      ["experiments/rollup", "GET"],
      ["moderation/items/m1/media/p1", "GET"],
      ["reviews?export=csv&state=published", "GET"],
    ] as const) {
      expect(await statusOf(path, method, 85_000), path).toBe(201);
      expect(await statusOf(path, method, 95_000), path).toBe(502);
    }
    expect(await statusOf("reviews/r1/affiliation", "POST", 16_000)).toBe(502);
    expect(await statusOf("reviews?state=published", "GET", 16_000)).toBe(502);
    expect(await statusOf("moderation/items/m1/media/p1", "DELETE", 16_000)).toBe(502);
    expect(await statusOf("reviews/r1/replies", "POST", 95_000)).toBe(201);
  });
});

describe("the Node server", () => {
  it("forwards the socket address when it trusts a proxy that sent none", async () => {
    const { sent, fetchImpl } = upstream();
    const trusted = await serve(
      { REVIEWS_API_URL: "https://api.example.test", STUDIO_TRUST_PROXY: "true" },
      fetchImpl,
    );
    const untrusted = await serve({ REVIEWS_API_URL: "https://api.example.test" }, fetchImpl);
    try {
      await trusted.send("/api/v1/admin/moderation/queue", "GET", {});
      await trusted.send("/api/v1/admin/moderation/queue", "GET", {
        "x-forwarded-for": "203.0.113.7",
      });
      await untrusted.send("/api/v1/admin/moderation/queue", "GET", {});
    } finally {
      await trusted.close();
      await untrusted.close();
    }
    expect(sent[0]?.headers.get("x-forwarded-for")).toMatch(/127\.0\.0\.1$/);
    expect(sent[1]?.headers.get("x-forwarded-for")).toBe("203.0.113.7");
    expect(sent[2]?.headers.has("x-forwarded-for")).toBe(false);
  });

  it("gives a signed-in import the 12 MiB cap and caps the login body", async () => {
    const { sent, fetchImpl } = upstream();
    const server = await serve(LOCAL, fetchImpl);
    try {
      const signIn = await server.send(
        "/api/auth/local/login",
        "POST",
        { "content-type": "application/json", "sec-fetch-site": "same-origin" },
        JSON.stringify({ password: PASSWORD }),
      );
      expect(signIn.status).toBe(200);
      const cookie = String(signIn.headers["set-cookie"]).split(";")[0] ?? "";
      sent.length = 0;
      const file = "e".repeat(3 * 1024 * 1024);
      const upload = (headers: Record<string, string>) =>
        server.send(
          "/api/v1/admin/imports",
          "POST",
          {
            "content-type": "text/csv",
            "sec-fetch-site": "same-origin",
            "content-length": String(file.length),
            ...headers,
          },
          file,
        );
      expect((await upload({ cookie })).status).toBe(200);
      expect((await upload({})).status).toBe(413);
      expect(sent).toHaveLength(1);
      expect(verify(sent[0]!)).not.toBeNull();

      const huge = await server.send(
        "/api/auth/local/login",
        "POST",
        {
          "content-type": "application/json",
          "sec-fetch-site": "same-origin",
          "content-length": "10000",
        },
        "x".repeat(10000),
      );
      expect(huge.status).toBe(413);
    } finally {
      await server.close();
    }
  });
});
