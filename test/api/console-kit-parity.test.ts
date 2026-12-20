// Differential tests: Reviews' Console auth and `@archwayai/console-kit@0.1.0` (vendored, unmodified,
// in test/support) get identical input and must give identical answers.
import { generateKeyPairSync, randomBytes, randomUUID, sign, type KeyObject } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createConsoleOidcVerifier,
  createMemoryNonceStore,
  decodeCanonicalBase64Secret,
  pinnedJwksFetch,
  signConsoleS2sRequest,
  verifyConsoleS2sRequest,
  type ConsoleOidcConfig,
  type JwksFetch,
  type JwksTransportResponse,
  type S2sNonceStore,
} from "../../src/api/console-auth.ts";
import { createConsoleOidcVerifier as kitVerifier } from "../support/console-kit-0.1.0/oidc.ts";
import {
  createMemoryNonceStore as kitMemoryNonceStore,
  decodeCanonicalBase64Secret as kitDecodeSecret,
  signConsoleS2sRequest as kitSign,
  verifyConsoleS2sRequest as kitVerifyS2s,
} from "../support/console-kit-0.1.0/s2s.ts";

const APP = "https://reviews.example.org";
const ISSUER = "https://console.example.com";
const CLIENT_ID = "console-reviews-client";
const b64u = (value: string | Buffer) => Buffer.from(value).toString("base64url");

function set(h: Record<string, string>, name: string, value: string) {
  h[name] = value;
}
function prefix(h: Record<string, string>, name: string) {
  h[name] = "v1=" + h[name];
}
function upper(h: Record<string, string>, name: string) {
  h[name] = (h[name] ?? "").toUpperCase();
}
function lower(h: Record<string, string>, name: string) {
  h[name] = (h[name] ?? "").toLowerCase();
}
function pad(h: Record<string, string>) {
  h["x-archway-s2s-timestamp"] = "0" + h["x-archway-s2s-timestamp"];
}

// ---------------------------------------------------------------------------------------------
// S2S
// ---------------------------------------------------------------------------------------------

describe("S2S wire parity", () => {
  const secretBase64 = randomBytes(32).toString("base64");
  const secret = Buffer.from(secretBase64, "base64");
  const NOW_MS = 1_800_000_000_000;
  const nowSec = NOW_MS / 1000;
  const storeId = randomUUID().toUpperCase();
  const body = JSON.stringify({ config: { a: 1 } });
  const base = {
    method: "POST",
    pathname: "/v1/config/validate",
    search: "?b=2&a=1",
    body,
    secretBase64,
    orgId: "Org_Conformance.1",
    storeId,
    workspaceId: "ws:1",
    timestampSec: nowSec,
    nonce: "nonce.with.dots-0001",
  };

  it("signs byte-identically: raw 64-hex signature, exact org, lowercased UUID store", () => {
    const ours = signConsoleS2sRequest(base);
    expect(ours).toEqual({ ...kitSign(base) });
    expect(ours["x-archway-s2s-signature"]).toMatch(/^[0-9a-f]{64}$/);
    expect(ours["x-archway-org-id"]).toBe("Org_Conformance.1");
    expect(ours["x-archway-store-id"]).toBe(storeId.toLowerCase());
  });

  it.each([
    ["an invalid org", { orgId: "org/1" }],
    ["an invalid store", { storeId: "store 1" }],
    ["an invalid workspace", { workspaceId: "" }],
    ["a short nonce", { nonce: "short" }],
    ["a zero timestamp", { timestampSec: 0 }],
    ["a bad method", { method: "GE T" }],
    ["a pathname with a query", { pathname: "/v1/config/x?y" }],
    ["a weak secret", { secretBase64: randomBytes(31).toString("base64") }],
  ])("both signers refuse %s", (_name, change) => {
    expect(() => signConsoleS2sRequest({ ...base, ...change })).toThrow();
    expect(() => kitSign({ ...base, ...change })).toThrow();
  });

  type Mutation = (headers: Record<string, string>) => void;
  interface Case {
    readonly name: string;
    readonly search?: string;
    readonly mutate?: Mutation;
    readonly nonceStore?: () => S2sNonceStore;
    readonly maxSkewSeconds?: number;
    readonly body?: string;
  }

  const cases: Case[] = [
    { name: "the signed request" },
    { name: "a v1= prefixed signature", mutate: (h) => prefix(h, "x-archway-s2s-signature") },
    { name: "an uppercase hex signature", mutate: (h) => upper(h, "x-archway-s2s-signature") },
    { name: "a tampered body", body: JSON.stringify({ config: { a: 2 } }) },
    { name: "a different query", search: "?a=1&b=2" },
    { name: "a malformed workspace header", mutate: (h) => set(h, "x-archway-workspace", "a b") },
    { name: "an empty workspace header", mutate: (h) => set(h, "x-archway-workspace", "") },
    { name: "a ?? query prefix", search: "??b=2" },
    { name: "a ?workspace key", search: "?%3Fworkspace=x" },
    { name: "a WORKSPACE_ID key", search: "?WORKSPACE_ID=x" },
    { name: "a fragment in the query", search: "?a=%23" },
    { name: "a zero timestamp", mutate: (h) => set(h, "x-archway-s2s-timestamp", "0") },
    { name: "a zero-padded timestamp", mutate: (h) => pad(h) },
    { name: "a skewed timestamp", mutate: (h) => set(h, "x-archway-s2s-timestamp", "1") },
    { name: "a short nonce", mutate: (h) => set(h, "x-archway-s2s-nonce", "abc") },
    { name: "a nonce with a slash", mutate: (h) => set(h, "x-archway-s2s-nonce", "a/".repeat(9)) },
    { name: "an invalid org header", mutate: (h) => set(h, "x-archway-org-id", "org 1") },
    { name: "a lowercased org header", mutate: (h) => lower(h, "x-archway-org-id") },
    { name: "an uppercased store header", mutate: (h) => upper(h, "x-archway-store-id") },
    { name: "an empty store header", mutate: (h) => set(h, "x-archway-store-id", "") },
    { name: "an invalid store header", mutate: (h) => set(h, "x-archway-store-id", "s 1") },
    { name: "an Authorization header", mutate: (h) => set(h, "authorization", "Bearer x") },
    { name: "a blank Authorization header", mutate: (h) => set(h, "authorization", " ") },
    { name: "a skew over 3600", maxSkewSeconds: 3601 },
    { name: "a throwing nonce store", nonceStore: () => ({ consume: () => Promise.reject() }) },
    { name: "a full nonce store", nonceStore: () => ({ consume: () => false }) },
  ];

  it.each(cases)("verifiers agree on $name", async (c) => {
    const headers: Record<string, string> = { ...kitSign(base) };
    c.mutate?.(headers);
    const search = c.search ?? base.search;
    const requestBody = c.body ?? body;
    const ours = await verifyConsoleS2sRequest({
      secret,
      request: new Request(APP + base.pathname + search, {
        method: "POST",
        headers,
        body: requestBody,
      }),
      nowMs: NOW_MS,
      nonceStore: c.nonceStore?.() ?? createMemoryNonceStore({ nowMs: () => NOW_MS }),
      ...(c.maxSkewSeconds !== undefined ? { maxSkewSeconds: c.maxSkewSeconds } : {}),
    });
    const kit = await kitVerifyS2s({
      method: "POST",
      pathname: base.pathname,
      search,
      body: requestBody,
      headers: new Headers(headers),
      secretBase64,
      nonceStore: c.nonceStore?.() ?? kitMemoryNonceStore({ nowMs: () => NOW_MS }),
      nowMs: () => NOW_MS,
      ...(c.maxSkewSeconds !== undefined ? { maxSkewSeconds: c.maxSkewSeconds } : {}),
    });
    const normalize = (r: typeof ours | typeof kit) =>
      r.ok
        ? {
            ok: true,
            ...("context" in r
              ? { orgId: r.context.orgId, storeId: r.context.storeId, ws: r.context.workspaceId }
              : { orgId: r.orgId, storeId: r.storeId, ws: r.workspaceId }),
          }
        : { ok: false, status: r.status, error: r.error };
    expect(normalize(ours)).toEqual(normalize(kit));
  });

  it("verifiers agree on a replay, and each holds the nonce for 2 * skew + 30 seconds", async () => {
    let now = NOW_MS;
    const ttls: number[] = [];
    const recording = (store: S2sNonceStore): S2sNonceStore => ({
      consume: (nonce, ttlMs) => (ttls.push(ttlMs), store.consume(nonce, ttlMs)),
    });
    const ours = recording(createMemoryNonceStore({ nowMs: () => now }));
    const kit = recording(kitMemoryNonceStore({ nowMs: () => now }));
    const headers = { ...kitSign({ ...base, timestampSec: Math.floor(now / 1000) }) };
    const run = async () => [
      await verifyConsoleS2sRequest({
        secret,
        request: new Request(APP + base.pathname + base.search, {
          method: "POST",
          headers,
          body,
        }),
        nowMs: now,
        nonceStore: ours,
        maxSkewSeconds: 10,
      }),
      await kitVerifyS2s({
        method: "POST",
        pathname: base.pathname,
        search: base.search,
        body,
        headers: new Headers(headers),
        secretBase64,
        nonceStore: kit,
        nowMs: () => now,
        maxSkewSeconds: 10,
      }),
    ];
    const [first, firstKit] = await run();
    expect(first?.ok && firstKit?.ok).toBe(true);
    const [replay, replayKit] = await run();
    expect(replay).toEqual(replayKit);
    expect(replay).toMatchObject({ ok: false, status: 401, error: "s2s_nonce_replayed" });
    expect(ttls).toEqual([50_000, 50_000, 50_000, 50_000]);
    now += 50_000;
    expect(await ours.consume("nonce.with.dots-0001", 1)).toBe(true);
  });

  it.each([
    ["canonical 32 bytes", randomBytes(32).toString("base64")],
    ["4096 characters", randomBytes(3072).toString("base64")],
    ["4100 characters", randomBytes(3075).toString("base64")],
    ["31 bytes", randomBytes(31).toString("base64")],
    ["base64url", "-_" + randomBytes(33).toString("base64").slice(2)],
    ["unpadded", randomBytes(32).toString("base64").replace(/=+$/, "")],
    ["non-canonical padding bits", randomBytes(32).toString("base64").replace(/.=$/, "B=")],
    ["empty", ""],
  ])("decodeCanonicalBase64Secret agrees on %s", (_name, value) => {
    expect(decodeCanonicalBase64Secret(value)?.toString("hex")).toEqual(
      kitDecodeSecret(value)?.toString("hex"),
    );
  });

  it("memory nonce stores agree on construction, capacity and expiry", () => {
    for (const maxEntries of [0, -1, 1.5, Number.NaN]) {
      expect(() => createMemoryNonceStore({ maxEntries })).toThrow();
      expect(() => kitMemoryNonceStore({ maxEntries })).toThrow();
    }
    let now = 1000;
    const stores = [
      createMemoryNonceStore({ maxEntries: 2, nowMs: () => now }),
      kitMemoryNonceStore({ maxEntries: 2, nowMs: () => now }),
    ];
    const step = (nonce: string, ttl: number) => stores.map((s) => s.consume(nonce, ttl));
    expect(step("a", 100)).toEqual([true, true]);
    expect(step("a", 100)).toEqual([false, false]);
    expect(step("b", 100)).toEqual([true, true]);
    expect(step("c", 100)).toEqual([false, false]);
    expect(step("d", 0)).toEqual([false, false]);
    now += 100;
    expect(step("c", 100)).toEqual([true, true]);
    expect(step("a", 100)).toEqual([true, true]);
  });
});

// ---------------------------------------------------------------------------------------------
// OIDC
// ---------------------------------------------------------------------------------------------

interface TestKey {
  readonly kid: string;
  readonly privateKey: KeyObject;
  readonly jwk: Record<string, unknown>;
}

function makeKey(kid: string, bits = 2048): TestKey {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: bits });
  const jwk = publicKey.export({ format: "jwk" }) as Record<string, unknown>;
  return { kid, privateKey, jwk: { ...jwk, kid, alg: "RS256", use: "sig" } };
}

function signJwt(key: TestKey, claims: Record<string, unknown>, header = {}): string {
  const input = `${b64u(JSON.stringify({ alg: "RS256", kid: key.kid, typ: "JWT", ...header }))}.${b64u(JSON.stringify(claims))}`;
  return `${input}.${sign("RSA-SHA256", Buffer.from(input), key.privateKey).toString("base64url")}`;
}

const ORG = "org_conformance_1";
const STORE = randomUUID();
const TENANT = randomUUID();

function reviewsConfig(): ConsoleOidcConfig {
  return {
    issuer: ISSUER,
    audience: APP,
    clientId: CLIENT_ID,
    jwksUrl: `${ISSUER}/.well-known/jwks.json`,
    maxTokenTtlSeconds: 3600,
    allowLoopbackHttp: false,
    storeScope: "required",
    allowedActorKinds: ["person"],
    allowedRoles: ["owner", "admin", "member"],
    roleMap: { owner: "lead", admin: "lead", member: "moderator" },
    bindings: [{ orgId: ORG, storeId: STORE, tenantId: TENANT }],
  };
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(reason: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type Outcome = { ok: true; tenantId: string | null } | { ok: false; status: number; error: string };

/** Builds a Reviews verifier and a kit verifier that share one clock and one JWKS source. */
function pair(
  source: () => Promise<unknown>,
  options: { resolveBinding?: () => string | null | Promise<string | null> } = {},
) {
  let nowMs = 1_800_000_000_000;
  const clock = { now: () => new Date(nowMs) };
  let fetches = { reviews: 0, kit: 0 };
  const ours = createConsoleOidcVerifier(reviewsConfig(), {
    clock,
    fetchJwks: async () => {
      fetches.reviews += 1;
      return source();
    },
    ...(options.resolveBinding ? { resolveBinding: options.resolveBinding } : {}),
  });
  const kit = kitVerifier(
    {
      issuer: ISSUER,
      audience: APP,
      clientId: CLIENT_ID,
      storeScope: "required",
      allowedActorKinds: ["person"],
      allowedRoles: ["owner", "admin", "member"],
      roleMap: { owner: "lead", admin: "lead", member: "moderator" },
      bindings: new Map([[`${ORG}\0${STORE}`, TENANT]]),
    },
    {
      nowMs: () => nowMs,
      fetchJwks: async () => {
        fetches.kit += 1;
        return new Response(JSON.stringify(await source()));
      },
      ...(options.resolveBinding ? { resolveBinding: options.resolveBinding } : {}),
    },
  );
  const outcome = (r: Awaited<ReturnType<typeof ours>> | Awaited<ReturnType<typeof kit.verify>>) =>
    (r.ok
      ? { ok: true, tenantId: r.principal.tenantId }
      : { ok: false, status: r.status, error: r.error }) as Outcome;
  return {
    advance: (ms: number) => (nowMs += ms),
    nowSec: () => Math.floor(nowMs / 1000),
    fetches: () => fetches,
    resetFetches: () => (fetches = { reviews: 0, kit: 0 }),
    reviews: async (token: string) => outcome(await ours(token)),
    kit: async (token: string) => outcome(await kit.verify(token)),
  };
}

const omit = (name: string) => (c: Record<string, unknown>) => {
  delete c[name];
};

function reply(body: AsyncIterable<Uint8Array>) {
  const r = {
    status: 200,
    headers: {},
    body,
    destroyed: false,
    destroy: () => (r.destroyed = true),
  };
  return r as JwksTransportResponse & { destroyed: boolean };
}

describe("OIDC verifier parity", () => {
  const key = makeKey("kid-1");
  const jwks = { keys: [key.jwk] };
  const verifiers = pair(async () => jwks);

  function claims(extra: Record<string, unknown> = {}): Record<string, unknown> {
    const iat = verifiers.nowSec();
    return {
      iss: ISSUER,
      aud: APP,
      azp: CLIENT_ID,
      sub: "user-1",
      iat,
      exp: iat + 600,
      actor_kind: "person",
      org_id: ORG,
      org_role: "owner",
      store_id: STORE,
      ...extra,
    };
  }

  const rows: [
    string,
    Record<string, unknown> | ((c: Record<string, unknown>) => void),
    object?,
  ][] = [
    ["the baseline token", {}],
    ["no jti", omit("jti")],
    ["a jti identifier", { jti: "a:b.c-d_e" }],
    ["a numeric jti", { jti: 7 }],
    ["a 129-character jti", { jti: "j".repeat(129) }],
    ["an audience array", { aud: ["https://other.example.com", APP] }],
    ["an audience array with an empty entry", { aud: [APP, ""] }],
    ["an empty audience array", { aud: [] }],
    ["a wrong audience", { aud: "reviews-api" }],
    ["nbf equal to exp", (c) => (c.nbf = c.exp)],
    ["nbf 31 s ahead", (c) => (c.nbf = (c.iat as number) + 31)],
    ["nbf 30 s ahead", (c) => (c.nbf = (c.iat as number) + 30)],
    ["iat 45 s ahead", (c) => ((c.iat = (c.iat as number) + 45), (c.exp = (c.iat as number) + 60))],
    ["iat 30 s ahead", (c) => ((c.iat = (c.iat as number) + 30), (c.exp = (c.iat as number) + 60))],
    ["exp 29 s ago", (c) => ((c.iat = (c.iat as number) - 89), (c.exp = (c.iat as number) + 60))],
    ["exp 30 s ago", (c) => ((c.iat = (c.iat as number) - 90), (c.exp = (c.iat as number) + 60))],
    ["a 3601 s lifetime", (c) => (c.exp = (c.iat as number) + 3601)],
    ["a fractional exp", (c) => (c.exp = (c.exp as number) + 0.5)],
    ["typ application/at+jwt", {}, { typ: "application/at+jwt" }],
    ["typ APPLICATION/JWT", {}, { typ: "APPLICATION/JWT" }],
    ["typ JOSE", {}, { typ: "JOSE" }],
    ["a padded kid header", {}, { kid: " kid-1" }],
    ["a 257-character kid header", {}, { kid: "k".repeat(257) }],
    ["a wrong azp", { azp: "other" }],
    ["a wrong client_id", { client_id: "other" }],
    ["client_id alone", (c) => ((c.client_id = CLIENT_ID), delete c.azp)],
    ["neither client claim", omit("azp")],
    ["a numeric azp", { azp: 1 }],
    ["actor_kind agent", { actor_kind: "agent" }],
    ["actor_kind human", { actor_kind: "human" }],
    ["no actor_kind", omit("actor_kind")],
    ["plural store_ids", { store_ids: [STORE] }],
    ["an invalid store_role", { store_role: "Lead" }],
    ["a valid store_role", { store_role: "store:lead" }],
    ["a store_role without a store", (c) => ((c.store_role = "lead"), delete c.store_id)],
    ["a malformed commerce_org_id", { commerce_org_id: "org-1" }],
    ["an uppercase commerce_org_id", { commerce_org_id: randomUUID().toUpperCase() }],
    ["an empty store_id", { store_id: "" }],
    ["a null store_id", { store_id: null }],
    ["no store_id", omit("store_id")],
    ["an uppercase store_id", { store_id: STORE.toUpperCase() }],
    ["an unbound store", { store_id: randomUUID() }],
    ["an uppercase org", { org_id: ORG.toUpperCase() }],
    ["an invalid org", { org_id: "org 1" }],
    ["org_role viewer", { org_role: "viewer" }],
    ["org_role member", { org_role: "member" }],
    ["a bad subject", { sub: "a b" }],
  ];

  it.each(rows)("agrees on %s", async (_name, change, header) => {
    const c = claims();
    if (typeof change === "function") change(c);
    else Object.assign(c, change);
    const token = signJwt(key, c, header);
    expect(await verifiers.reviews(token)).toEqual(await verifiers.kit(token));
  });

  it("agrees on binding resolver outcomes, including a throw as 503", async () => {
    for (const resolveBinding of [
      () => TENANT.toUpperCase(),
      () => null,
      () => "not-a-uuid",
      () => {
        throw new Error("down");
      },
      () => Promise.reject(new Error("down")),
    ]) {
      const v = pair(async () => jwks, { resolveBinding });
      const token = signJwt(key, { ...claims(), iat: v.nowSec(), exp: v.nowSec() + 600 });
      expect(await v.reviews(token)).toEqual(await v.kit(token));
    }
    const failing = pair(async () => jwks, {
      resolveBinding: () => {
        throw new Error("down");
      },
    });
    const token = signJwt(key, { ...claims(), iat: failing.nowSec(), exp: failing.nowSec() + 600 });
    expect(await failing.reviews(token)).toEqual({
      ok: false,
      status: 503,
      error: "console_oidc_unavailable",
    });
  });

  it("agrees on a mixed key set: the selected key works, unrelated entries stay unusable", async () => {
    const good = makeKey("good");
    const dup = [makeKey("dup"), makeKey("dup")];
    const ops = makeKey("ops");
    const leadingZero = makeKey("zero-n");
    const weakE = makeKey("weak-e");
    const document = {
      keys: [
        good.jwk,
        dup[0]!.jwk,
        dup[1]!.jwk,
        { ...ops.jwk, key_ops: ["verify", "sign"] },
        { ...makeKey("verify-only").jwk, key_ops: ["verify"] },
        {
          ...leadingZero.jwk,
          n: b64u(
            Buffer.concat([
              Buffer.from([0]),
              Buffer.from(leadingZero.jwk.n as string, "base64url"),
            ]),
          ),
        },
        { ...weakE.jwk, e: b64u(Buffer.from([3])) },
        { ...makeKey("private").jwk, d: "AQAB" },
        { ...makeKey("hs").jwk, alg: "HS256" },
        { ...makeKey("enc").jwk, use: "enc" },
        { ...makeKey("weak", 1024).jwk },
      ],
    };
    const v = pair(async () => document);
    for (const k of [good, dup[0]!, dup[1]!, ops, leadingZero, weakE]) {
      const token = signJwt(k, { ...claims(), iat: v.nowSec(), exp: v.nowSec() + 600 });
      const ours = await v.reviews(token);
      expect(ours, k.kid).toEqual(await v.kit(token));
      expect(ours.ok, k.kid).toBe(k === good);
    }
    expect(v.fetches()).toEqual({ reviews: 1, kit: 1 });
  });

  it.each([
    ["an empty key list", { keys: [] }],
    ["no keys member", {}],
    ["a keys string", { keys: "x" }],
    ["an array entry", { keys: [[1]] }],
    ["101 keys", { keys: Array.from({ length: 101 }, (_, i) => ({ kid: `k${i}` })) }],
  ])("agrees that %s is unavailable (503)", async (_name, document) => {
    const v = pair(async () => document);
    const token = signJwt(key, { ...claims(), iat: v.nowSec(), exp: v.nowSec() + 600 });
    const ours = await v.reviews(token);
    expect(ours).toEqual(await v.kit(token));
    expect(ours).toEqual({ ok: false, status: 503, error: "console_oidc_unavailable" });
  });

  it("refuses a clock tolerance outside 0..120 at construction", () => {
    for (const clockToleranceSeconds of [-1, 121, 1.5]) {
      expect(() =>
        createConsoleOidcVerifier(reviewsConfig(), {
          clock: { now: () => new Date() },
          clockToleranceSeconds,
        }),
      ).toThrow(RangeError);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// JWKS refresh under concurrency, with a deferred fetch
// ---------------------------------------------------------------------------------------------

function harness() {
  let pending = deferred<unknown>();
  const v = pair(() => pending.promise);
  const token = (k: TestKey) =>
    signJwt(k, {
      iss: ISSUER,
      aud: APP,
      azp: CLIENT_ID,
      sub: "user-1",
      iat: v.nowSec(),
      exp: v.nowSec() + 600,
      actor_kind: "person",
      org_id: ORG,
      org_role: "owner",
      store_id: STORE,
    });
  /** Starts three concurrent calls on each verifier, then settles the shared fetch. */
  async function burst(k: TestKey, settle: (d: Deferred<unknown>) => void) {
    const t = token(k);
    const calls = [0, 1, 2].flatMap(() => [v.reviews(t), v.kit(t)]);
    await Promise.resolve();
    settle(pending);
    pending = deferred<unknown>();
    const results = await Promise.all(calls);
    return {
      reviews: results.filter((_, i) => i % 2 === 0),
      kit: results.filter((_, i) => i % 2 === 1),
    };
  }
  return { v, burst, token };
}

describe("JWKS refresh concurrency", () => {
  const key = makeKey("kid-1");
  const rotated = makeKey("kid-2");

  const OK = { ok: true, tenantId: TENANT };
  const UNAVAILABLE = { ok: false, status: 503, error: "console_oidc_unavailable" };
  const UNAUTHORIZED = { ok: false, status: 401, error: "unauthorized" };

  it("startup, expiry and rotation: every concurrent caller joins one fetch", async () => {
    const { v, burst } = harness();
    const startup = await burst(key, (d) => d.resolve({ keys: [key.jwk] }));
    expect(startup).toEqual({ reviews: [OK, OK, OK], kit: [OK, OK, OK] });
    expect(v.fetches()).toEqual({ reviews: 1, kit: 1 });

    v.advance(10 * 60_000 + 1);
    const expiry = await burst(key, (d) => d.resolve({ keys: [key.jwk] }));
    expect(expiry).toEqual({ reviews: [OK, OK, OK], kit: [OK, OK, OK] });
    expect(v.fetches()).toEqual({ reviews: 2, kit: 2 });

    v.advance(31_000);
    const rotation = await burst(rotated, (d) => d.resolve({ keys: [key.jwk, rotated.jwk] }));
    expect(rotation).toEqual({ reviews: [OK, OK, OK], kit: [OK, OK, OK] });
    expect(v.fetches()).toEqual({ reviews: 3, kit: 3 });
  });

  it("failure: concurrent callers share one 503, retries wait 30 s, a clock rollback retries", async () => {
    const { v, burst } = harness();
    const failed = await burst(key, (d) => d.reject(new Error("down")));
    expect(failed).toEqual({
      reviews: [UNAVAILABLE, UNAVAILABLE, UNAVAILABLE],
      kit: [UNAVAILABLE, UNAVAILABLE, UNAVAILABLE],
    });
    expect(v.fetches()).toEqual({ reviews: 1, kit: 1 });

    v.advance(6_000);
    const cooling = await burst(key, () => {});
    expect(cooling).toEqual({
      reviews: [UNAVAILABLE, UNAVAILABLE, UNAVAILABLE],
      kit: [UNAVAILABLE, UNAVAILABLE, UNAVAILABLE],
    });
    expect(v.fetches()).toEqual({ reviews: 1, kit: 1 });

    v.advance(-60_000);
    const rolledBack = await burst(key, (d) => d.resolve({ keys: [key.jwk] }));
    expect(rolledBack).toEqual({ reviews: [OK, OK, OK], kit: [OK, OK, OK] });
    expect(v.fetches()).toEqual({ reviews: 2, kit: 2 });
  });

  it("rotation: a failed fetch is 503, a fetched set without the kid is 401", async () => {
    const { v, burst } = harness();
    await burst(key, (d) => d.resolve({ keys: [key.jwk] }));
    v.advance(31_000);
    const failedRotation = await burst(rotated, (d) => d.reject(new Error("down")));
    expect(failedRotation).toEqual({
      reviews: [UNAVAILABLE, UNAVAILABLE, UNAVAILABLE],
      kit: [UNAVAILABLE, UNAVAILABLE, UNAVAILABLE],
    });
    const cached = await burst(key, () => {});
    expect(cached).toEqual({ reviews: [OK, OK, OK], kit: [OK, OK, OK] });
    v.advance(31_000);
    const missing = await burst(rotated, (d) => d.resolve({ keys: [key.jwk] }));
    expect(missing).toEqual({
      reviews: [UNAUTHORIZED, UNAUTHORIZED, UNAUTHORIZED],
      kit: [UNAUTHORIZED, UNAUTHORIZED, UNAUTHORIZED],
    });
    expect(v.fetches()).toEqual({ reviews: 3, kit: 3 });
  });
});

// ---------------------------------------------------------------------------------------------
// The 5-second JWKS deadline covers DNS, connect and body
// ---------------------------------------------------------------------------------------------

describe("JWKS deadline", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const key = makeKey("kid-1");
  const doc = { keys: [key.jwk] };
  const encoded = new TextEncoder().encode(JSON.stringify(doc));
  const PUBLIC = [{ address: "93.184.216.34", family: 4 as const }];

  const stalled: AsyncIterable<Uint8Array> = {
    [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }),
  };
  async function* ok() {
    yield encoded;
  }

  function verifierWith(fetchJwks: JwksFetch) {
    let nowMs = 1_800_000_000_000;
    const verify = createConsoleOidcVerifier(reviewsConfig(), {
      clock: { now: () => new Date(nowMs) },
      fetchJwks,
    });
    const token = () =>
      signJwt(key, {
        iss: ISSUER,
        aud: APP,
        azp: CLIENT_ID,
        sub: "user-1",
        iat: Math.floor(nowMs / 1000),
        exp: Math.floor(nowMs / 1000) + 600,
        actor_kind: "person",
        org_id: ORG,
        org_role: "owner",
        store_id: STORE,
      });
    return { verify: () => verify(token()), advance: (ms: number) => (nowMs += ms) };
  }

  it("times out a slow DNS lookup at 5 s, caches nothing, and refreshes later", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let slow = true;
    let dialled = 0;
    const fetchJwks = pinnedJwksFetch(
      () =>
        slow
          ? new Promise((resolve) => setTimeout(() => resolve(PUBLIC), 60_000))
          : Promise.resolve(PUBLIC),
      async () => ((dialled += 1), reply(ok())),
    );
    const v = verifierWith(fetchJwks);
    const first = v.verify();
    await vi.advanceTimersByTimeAsync(4_999);
    let settled = false;
    void first.then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await first).toEqual({ ok: false, status: 503, error: "console_oidc_unavailable" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(dialled).toBe(0);
    slow = false;
    v.advance(31_000);
    expect((await v.verify()).ok).toBe(true);
    expect(dialled).toBe(1);
  });

  it("times out a stalled body at 5 s and destroys the response", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const res = reply(stalled);
    const v = verifierWith(
      pinnedJwksFetch(
        async () => PUBLIC,
        async () => res,
      ),
    );
    const result = v.verify();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await result).toEqual({ ok: false, status: 503, error: "console_oidc_unavailable" });
    expect(res.destroyed).toBe(true);
  });

  it("standalone, one 5 s budget spans DNS and body", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const res = reply(stalled);
    const fetchJwks = pinnedJwksFetch(
      () => new Promise((resolve) => setTimeout(() => resolve(PUBLIC), 3_000)),
      async () => res,
    );
    const result = fetchJwks(`${ISSUER}/.well-known/jwks.json`);
    const caught = result.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(res.destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await caught).toBeInstanceOf(Error);
    expect(res.destroyed).toBe(true);
  });

  it("never starts DNS once the caller's signal has aborted", async () => {
    let lookups = 0;
    const fetchJwks = pinnedJwksFetch(async () => {
      lookups += 1;
      throw new Error("dns down");
    });
    const controller = new AbortController();
    controller.abort();
    await expect(fetchJwks(`${ISSUER}/.well-known/jwks.json`, controller.signal)).rejects.toThrow();
    await Promise.resolve();
    expect(lookups).toBe(0);
  });

  it("never starts DNS when the caller aborts in the same turn as the fetch", async () => {
    let lookups = 0;
    let dialled = 0;
    const fetchJwks = pinnedJwksFetch(
      async () => ((lookups += 1), PUBLIC),
      async () => ((dialled += 1), reply(ok())),
    );
    const controller = new AbortController();
    const result = fetchJwks(`${ISSUER}/.well-known/jwks.json`, controller.signal);
    controller.abort();
    await expect(result).rejects.toThrow();
    await new Promise((resolve) => setImmediate(resolve));
    expect(lookups).toBe(0);
    expect(dialled).toBe(0);
  });

  it("destroys a response that arrives after the deadline", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const late = reply(ok());
    const fetchJwks = pinnedJwksFetch(
      async () => PUBLIC,
      () => new Promise((resolve) => setTimeout(() => resolve(late), 7_000)),
    );
    const caught = fetchJwks(`${ISSUER}/.well-known/jwks.json`).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await caught).toBeInstanceOf(Error);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(late.destroyed).toBe(true);
  });
});
