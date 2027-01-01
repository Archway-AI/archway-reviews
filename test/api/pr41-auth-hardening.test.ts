import { generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createAdminAuthenticator } from "../../src/api/auth.ts";
import { signConsoleS2sRequest } from "../../src/api/console-auth.ts";
import {
  parseAdminIdentity,
  signAdminS2SRequest,
  verifyAdminS2SRequest,
} from "../../src/domain/s2s-auth.ts";
import { createPgReplayNonceStore } from "../../src/store/replay-nonces.ts";
import { createTestDb, TestPool, type TestDb } from "../support/db.ts";
import { TestClock } from "../support/world.ts";

const clock = new TestClock();
const now = Math.floor(clock.now().getTime() / 1000);
const tenantId = randomUUID();
const secret = "pr41-admin-hmac-secret";
const APP = "https://reviews.example.org";

describe("S2S identity fails closed", () => {
  const base = { tenantId, actorId: "actor-1" };
  it("requires an explicit actor kind", () => {
    expect(parseAdminIdentity({ ...base, role: "lead" })).toBeNull();
    expect(parseAdminIdentity({ ...base, actorKind: undefined, role: "lead" })).toBeNull();
    expect(parseAdminIdentity({ ...base, actorKind: "robot", role: "lead" })).toBeNull();
  });
  it("never attaches a human role to an agent", () => {
    for (const role of ["lead", "moderator", "admin"])
      expect(parseAdminIdentity({ ...base, actorKind: "agent", role })).toBeNull();
    for (const role of ["agent", undefined, null, ""])
      expect(parseAdminIdentity({ ...base, actorKind: "agent", role })).toEqual({
        tenantId,
        actor: { kind: "agent", id: "actor-1" },
      });
  });
  it("requires a human role for a person", () => {
    for (const role of ["agent", undefined, null, ""])
      expect(parseAdminIdentity({ ...base, actorKind: "person", role })).toBeNull();
    expect(parseAdminIdentity({ ...base, actorKind: "person", role: "moderator" })).toEqual({
      tenantId,
      actor: { kind: "person", id: "actor-1", role: "moderator" },
    });
  });
});

const at = (seconds: number) => new Date((now + seconds) * 1000);

describe("S2S signature freshness and nonce binding", () => {
  const input = {
    secret,
    timestamp: now,
    method: "POST",
    pathnameAndQuery: "/v1/admin/profile",
    rawBody: "{}",
    tenantId,
    actorId: "lead-1",
    actorKind: "person",
    role: "lead",
  } as const;
  it("allows at most 60 seconds of future skew but the full window in the past", () => {
    const signature = signAdminS2SRequest(input);
    expect(verifyAdminS2SRequest({ ...input, signature, now: at(-60) })).toBeTruthy();
    expect(verifyAdminS2SRequest({ ...input, signature, now: at(-61) })).toBeNull();
    expect(verifyAdminS2SRequest({ ...input, signature, now: at(300) })).toBeTruthy();
    expect(verifyAdminS2SRequest({ ...input, signature, now: at(301) })).toBeNull();
  });
  it("covers the optional nonce with the signature", () => {
    const nonce = "nonce-0123456789abcdef";
    const signature = signAdminS2SRequest({ ...input, nonce });
    const current = clock.now();
    expect(verifyAdminS2SRequest({ ...input, nonce, signature, now: current })).toBeTruthy();
    expect(verifyAdminS2SRequest({ ...input, signature, now: current })).toBeNull();
    expect(
      verifyAdminS2SRequest({ ...input, nonce: nonce + "x", signature, now: current }),
    ).toBeNull();
    expect(() => signAdminS2SRequest({ ...input, nonce: "short" })).toThrow();
  });
});

function trackedBody() {
  const state = { pulled: false };
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        state.pulled = true;
        controller.enqueue(new TextEncoder().encode("{}"));
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  return { body, state };
}

function signedHeaders(overrides: Record<string, string> = {}, nonce?: string) {
  const path = "/v1/admin/profile";
  const signature = signAdminS2SRequest({
    secret,
    timestamp: now,
    method: "POST",
    pathnameAndQuery: path,
    rawBody: "{}",
    tenantId,
    actorId: "lead-1",
    actorKind: "person",
    role: "lead",
    ...(nonce ? { nonce } : {}),
  });
  return {
    "x-archway-timestamp": String(now),
    "x-archway-tenant": tenantId,
    "x-archway-actor": "lead-1",
    "x-archway-actor-kind": "person",
    "x-archway-role": "lead",
    "x-archway-admin-signature": signature,
    ...(nonce ? { "x-archway-nonce": nonce } : {}),
    ...overrides,
  };
}

const post = (headers: Record<string, string>, body: string | ReadableStream<Uint8Array> = "{}") =>
  new Request(APP + "/v1/admin/profile", { method: "POST", headers, body, duplex: "half" });

describe("legacy S2S authenticator", () => {
  const authenticate = createAdminAuthenticator({ clock, adminHmacSecret: secret });

  it("accepts a valid signed request", async () => {
    expect(await authenticate(post(signedHeaders()))).toEqual({
      tenantId,
      actor: { kind: "person", id: "lead-1", role: "lead" },
    });
  });

  it("rejects malformed, stale and unauthenticated requests before reading the body", async () => {
    for (const overrides of [
      { "x-archway-admin-signature": "v1=zz" },
      { "x-archway-timestamp": String(now - 301) },
      { "x-archway-timestamp": String(now + 61) },
      { "x-archway-timestamp": "1e9" },
      { "x-archway-actor-kind": "" },
      { "x-archway-actor-kind": "agent" },
      { "x-archway-tenant": "not-a-uuid" },
      { "x-archway-nonce": "bad nonce" },
    ]) {
      const { body, state } = trackedBody();
      expect(await authenticate(post(signedHeaders(overrides), body))).toBeNull();
      expect(state.pulled, JSON.stringify(overrides)).toBe(false);
    }
  });

  it("rejects a replayed nonce", async () => {
    const nonce = "replay-0123456789abcdef";
    const first = await authenticate.detailed(post(signedHeaders({}, nonce)));
    expect(first.ok).toBe(true);
    expect(await authenticate.detailed(post(signedHeaders({}, nonce)))).toEqual({
      ok: false,
      status: 401,
      error: "nonce_replayed",
    });
  });
});

const s2sSecret = randomBytes(32);
const consoleS2sRequest = (nonce: string) =>
  new Request(APP + "/v1/config/profile", {
    method: "POST",
    headers: signConsoleS2sRequest({
      method: "POST",
      pathname: "/v1/config/profile",
      body: "{}",
      secretBase64: s2sSecret.toString("base64"),
      orgId: "org-1",
      workspaceId: tenantId,
      timestampSec: now,
      nonce,
    }),
    body: "{}",
  });

describe("Console S2S replay with the in-memory default", () => {
  it("rejects a replayed nonce", async () => {
    const authenticate = createAdminAuthenticator({ clock, consoleS2s: { secret: s2sSecret } });
    const nonce = randomBytes(16).toString("hex");
    expect((await authenticate.detailed(consoleS2sRequest(nonce))).ok).toBe(true);
    expect(await authenticate.detailed(consoleS2sRequest(nonce))).toEqual({
      ok: false,
      status: 401,
      error: "s2s_nonce_replayed",
    });
  });
});

describe("replay protection shared through Postgres across processes", () => {
  let db: TestDb;
  let otherPool: pg.Pool;
  let first: ReturnType<typeof createAdminAuthenticator>;
  let second: ReturnType<typeof createAdminAuthenticator>;

  beforeAll(async () => {
    db = await createTestDb();
    otherPool = new TestPool({ connectionString: db.pool.options.connectionString, max: 1 });
    const options = { clock, adminHmacSecret: secret, consoleS2s: { secret: s2sSecret } };
    first = createAdminAuthenticator({
      ...options,
      replayNonceStore: createPgReplayNonceStore(db.pool, clock),
    });
    second = createAdminAuthenticator({
      ...options,
      replayNonceStore: createPgReplayNonceStore(otherPool, clock),
    });
  });
  afterAll(async () => {
    await otherPool?.end();
    await db?.drop();
  });

  it("rejects an admin HMAC nonce that another process accepted", async () => {
    const nonce = `ha-${randomUUID()}`;
    expect((await first.detailed(post(signedHeaders({}, nonce)))).ok).toBe(true);
    expect(await second.detailed(post(signedHeaders({}, nonce)))).toEqual({
      ok: false,
      status: 401,
      error: "nonce_replayed",
    });
  });

  it("rejects a Console S2S nonce that another process accepted", async () => {
    const nonce = randomBytes(16).toString("hex");
    expect((await first.detailed(consoleS2sRequest(nonce))).ok).toBe(true);
    expect(await second.detailed(consoleS2sRequest(nonce))).toEqual({
      ok: false,
      status: 401,
      error: "s2s_nonce_replayed",
    });
  });
});

describe("replay nonce store outage", () => {
  const authenticate = createAdminAuthenticator({
    clock,
    adminHmacSecret: secret,
    consoleS2s: { secret: s2sSecret },
    replayNonceStore: { claim: () => Promise.reject(new Error("database unavailable")) },
  });

  it("answers 503 for a signed admin HMAC request, not 401", async () => {
    expect(await authenticate.detailed(post(signedHeaders({}, `down-${randomUUID()}`)))).toEqual({
      ok: false,
      status: 503,
      error: "nonce_store_unavailable",
    });
  });

  it("answers 503 for a signed Console S2S request", async () => {
    expect(await authenticate.detailed(consoleS2sRequest(randomBytes(16).toString("hex")))).toEqual(
      { ok: false, status: 503, error: "s2s_nonce_store_unavailable" },
    );
  });
});

const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const weak = generateKeyPairSync("rsa", { modulusLength: 1024 });
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const jwk = (key: typeof rsa, kid: string, extra: Record<string, unknown> = {}) => ({
  ...key.publicKey.export({ format: "jwk" }),
  kid,
  ...extra,
});
const oauth = { issuer: "https://issuer.example.org", audience: "reviews" };

function token(
  claims: Record<string, unknown> = {},
  header: Record<string, unknown> = {},
  key = rsa,
): string {
  const head = encode({ alg: "RS256", kid: "main", ...header });
  const payload = encode({
    iss: oauth.issuer,
    aud: oauth.audience,
    sub: "lead-1",
    tenant_id: tenantId,
    role: "lead",
    actor_kind: "person",
    exp: now + 600,
    ...claims,
  });
  const signature = sign("sha256", Buffer.from(head + "." + payload), key.privateKey);
  return `Bearer ${head}.${payload}.${signature.toString("base64url")}`;
}

const bearerRequest = (authorization: string) =>
  new Request(APP + "/v1/admin/profile", { headers: { authorization } });

const withKeys = (keys: unknown[]) =>
  createAdminAuthenticator({ clock, oauth: { ...oauth, jwks: { keys: keys as never } } });

describe("legacy bearer verifier", () => {
  const authenticate = createAdminAuthenticator({
    clock,
    oauth: { ...oauth, clientId: "reviews-app", jwks: { keys: [jwk(rsa, "main")] } },
  });
  const check = async (claims: Record<string, unknown>, header: Record<string, unknown> = {}) =>
    authenticate(bearerRequest(token(claims, header)));

  it("accepts access-token types and rejects other token types", async () => {
    for (const typ of [undefined, "JWT", "at+jwt", "application/at+jwt"])
      expect(await check({}, { typ })).toBeTruthy();
    for (const typ of ["id_token", "logout+jwt", 7]) expect(await check({}, { typ })).toBeNull();
  });

  it("bounds iat and the token lifetime", async () => {
    expect(await check({ iat: now })).toBeTruthy();
    expect(await check({ iat: now + 31 })).toBeNull();
    expect(await check({ iat: now - 3100, exp: now + 600 })).toBeNull();
    expect(await check({ iat: 1.5 })).toBeNull();
  });

  it("requires a matching authorized party for multi-audience tokens", async () => {
    const aud = [oauth.audience, "other"];
    expect(await check({ aud })).toBeNull();
    expect(await check({ aud, azp: "" })).toBeNull();
    expect(await check({ aud, azp: "someone-else" })).toBeNull();
    expect(await check({ aud, azp: "reviews-app" })).toBeTruthy();
    expect(await check({ aud, client_id: "reviews-app" })).toBeTruthy();
  });

  it("exposes OAuth scopes when present", async () => {
    expect((await check({ scope: "reviews:read reviews:write" }))?.scopes).toEqual(
      new Set(["reviews:read", "reviews:write"]),
    );
    expect((await check({ scp: ["reviews:read"] }))?.scopes).toEqual(new Set(["reviews:read"]));
    expect((await check({}))?.scopes).toBeUndefined();
    expect(await check({ scope: 7 })).toBeNull();
  });

  it("rejects private, weak and oversized key sets", async () => {
    const privateJwk = { ...rsa.privateKey.export({ format: "jwk" }), kid: "main" };
    expect(await withKeys([privateJwk])(bearerRequest(token()))).toBeNull();
    expect(await withKeys([jwk(weak, "main")])(bearerRequest(token({}, {}, weak)))).toBeNull();
    const many = Array.from({ length: 101 }, (_, i) => jwk(rsa, i === 0 ? "main" : `k${i}`));
    expect(await withKeys(many)(bearerRequest(token()))).toBeNull();
  });

  it("caps the fetched JWKS size and reuses compiled keys", async () => {
    const huge = JSON.stringify({ keys: [jwk(rsa, "main")], pad: "x".repeat(256 * 1024) });
    const tooBig = createAdminAuthenticator({
      clock,
      oauth: {
        ...oauth,
        jwksUrl: "https://issuer.example.org/keys",
        fetchImpl: vi.fn(async () => new Response(huge)),
      },
    });
    expect(await tooBig(bearerRequest(token()))).toBeNull();

    const fetchImpl = vi.fn(async () => Response.json({ keys: [jwk(rsa, "main")] }));
    const cached = createAdminAuthenticator({
      clock,
      oauth: { ...oauth, jwksUrl: "https://issuer.example.org/keys", fetchImpl },
    });
    for (let i = 0; i < 3; i++) expect(await cached(bearerRequest(token()))).toBeTruthy();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
