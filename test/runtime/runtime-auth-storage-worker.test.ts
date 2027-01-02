import { CaptureMailProvider } from "@archwayai/sender-port";
import { once } from "node:events";
import { request as httpRequest } from "node:http";
import { createServer } from "node:net";
import { execFileSync, spawn } from "node:child_process";
import { generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import { createAdminAuthenticator } from "../../src/api/auth.ts";
import { signAdminS2SRequest, verifyAdminS2SRequest } from "../../src/domain/s2s-auth.ts";
import { signS3PutRequest } from "../../src/domain/s3-sigv4.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp, createNodeReviewsServer } from "../../src/runtime/server.ts";
import {
  createInMemoryMediaStorage,
  createS3MediaStorage,
} from "../../src/service/media-storage.ts";
import { createReviewsWorkerRunner } from "../../src/service/worker-runner.ts";
import { TestPool } from "../support/db.ts";
import { createWorld, DAY, lead, reviewInput, TestClock } from "../support/world.ts";

const secret = () => randomBytes(32).toString("base64");
const env = {
  DATABASE_URL: "postgresql://localhost/reviews",
  APP_BASE_URL: "https://reviews.example.org",
  KEYRING_JSON: JSON.stringify({ primary: secret() }),
  KEYRING_PRIMARY_KEY_ID: "primary",
  CHECKOUT_SIGNING_SECRET: secret(),
  SENDER_HMAC_SECRET: secret(),
  ADMIN_HMAC_SECRET: secret(),
  OAUTH_ISSUER_URL: "https://issuer.example.org",
  OAUTH_JWKS_URL: "https://issuer.example.org/keys",
  OAUTH_AUDIENCE: "reviews",
};
const config = parseRuntimeConfig(env);
const clock = new TestClock();
const tenantId = randomUUID();
const timestamp = clock.now().getTime() / 1000;
const fields = {
  secret: env.ADMIN_HMAC_SECRET,
  method: "GET",
  pathnameAndQuery: "/v1/admin/profile",
  timestamp,
  tenantId,
  actorId: lead.id,
  actorKind: "person",
  role: "lead",
  rawBody: "",
} as const;
const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const ed = generateKeyPairSync("ed25519");
const keys = [rsa, ed].map(({ publicKey }, i) => ({
  ...publicKey.export({ format: "jwk" }),
  kid: String(i),
}));
const oauth = { issuer: env.OAUTH_ISSUER_URL, audience: env.OAUTH_AUDIENCE, jwks: { keys } };
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
function bearer(changes: Record<string, unknown> = {}, useEd = false, kid = useEd ? "1" : "0") {
  const header = encode({ alg: useEd ? "EdDSA" : "RS256", kid });
  const payload = encode({
    iss: oauth.issuer,
    aud: oauth.audience,
    sub: lead.id,
    tenant_id: tenantId,
    role: lead.role,
    actor_kind: "person",
    exp: timestamp + 600,
    ...changes,
  });
  const data = header + "." + payload;
  const sig = sign(
    useEd ? null : "sha256",
    Buffer.from(data),
    useEd ? ed.privateKey : rsa.privateKey,
  );
  return "Bearer " + data + "." + sig.toString("base64url");
}
const request = (authorization: string) =>
  new Request(env.APP_BASE_URL, { headers: { authorization } });

describe("runtime configuration", () => {
  it("defaults to port 3000 and rejects partial configuration and invalid secrets without echoes", () => {
    expect(config).toMatchObject({ host: "0.0.0.0", port: 3000 });
    for (const [name, value] of Object.entries({
      PORT: "65536",
      WORKER_INTERVAL_MS: "1.5",
      DATABASE_URL: "bad-url",
      KEYRING_JSON: "sensitive",
      ADMIN_HMAC_SECRET: "short",
      KEYRING_PRIMARY_KEY_ID: "unknown",
      OAUTH_JWKS_URL: "http://issuer.example.org",
      MEDIA_S3_BUCKET: "media",
    })) {
      expect(() => parseRuntimeConfig({ ...env, [name]: value })).toThrow(
        /^Invalid or missing [A-Z0-9_]+$/,
      );
    }
  });
});

describe("admin authentication", () => {
  it("binds exact bytes, query, tenant and timestamp with a configurable skew", () => {
    const input = {
      ...fields,
      rawBody: "π",
      method: "post",
      pathnameAndQuery: "/v1/admin/profile?mode=plan",
    };
    const signed = { ...input, signature: signAdminS2SRequest(input), now: clock.now() };
    expect(verifyAdminS2SRequest(signed)).toEqual({ tenantId, actor: lead });
    for (const changes of [
      { rawBody: "p" },
      { tenantId: randomUUID() },
      { role: "admin" },
      { actorKind: "rule" },
      { pathnameAndQuery: fields.pathnameAndQuery },
      { now: new Date((timestamp + 301) * 1000) },
      { now: new Date((timestamp - 301) * 1000) },
    ]) {
      expect(verifyAdminS2SRequest({ ...signed, ...changes })).toBeNull();
    }
    expect(
      verifyAdminS2SRequest({
        ...signed,
        now: new Date((timestamp + 301) * 1000),
        maxSkewSeconds: 301,
      }),
    ).toBeTruthy();
    expect(() => signAdminS2SRequest({ ...input, tenantId: "unknown" })).toThrow();
  });
  it("verifies real RSA and Ed25519 signatures and checks claims and key selection", async () => {
    const authenticate = createAdminAuthenticator({ clock, oauth });
    expect(await authenticate(request(bearer()))).toEqual({ tenantId, actor: lead });
    expect(
      await authenticate(
        request(
          bearer(
            {
              actor_kind: "agent",
              role: undefined,
              aud: ["other", oauth.audience],
              azp: "agent-app",
            },
            true,
          ),
        ),
      ),
    ).toEqual({ tenantId, actor: { kind: "agent", id: lead.id } });
    for (const claims of [
      { iss: "other" },
      { aud: "other" },
      { exp: timestamp },
      { nbf: timestamp + 1 },
      { tenant_id: "invalid" },
      { sub: "" },
      { role: "owner" },
      { actor_kind: "rule" },
      { actor_kind: undefined },
      { actor_kind: null },
    ]) {
      expect(await authenticate(request(bearer(claims)))).toBeNull();
    }
    expect(await authenticate(request(bearer({}, false, "missing")))).toBeNull();
    expect(await authenticate(request(bearer() + "X"))).toBeNull();
  });
  it("coalesces JWKS loads and fails closed after cache expiry", async () => {
    const localClock = new TestClock();
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ keys }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    const authenticate = createAdminAuthenticator({
      clock: localClock,
      oauth: {
        issuer: oauth.issuer,
        audience: oauth.audience,
        jwksUrl: env.OAUTH_JWKS_URL,
        fetchImpl,
      },
    });
    const auth = () => authenticate(request(bearer()));
    expect(await Promise.all([auth(), auth()])).toEqual([
      { tenantId, actor: lead },
      { tenantId, actor: lead },
    ]);
    expect(await auth()).toBeTruthy();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    localClock.advance(301000);
    expect(await auth()).toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

describe("media storage", () => {
  const s3 = {
    endpoint: "https://s3.example.test",
    bucket: "photos",
    region: "auto",
    accessKeyId: "test-id",
    secretAccessKey: "test-secret",
  };
  const now = new Date("2026-01-02T03:04:05Z");
  const input = {
    ...s3,
    key: "media/a b.png",
    contentType: "image/png",
    body: Buffer.from("abc"),
    now,
  };
  it("matches an independent SigV4 PUT vector and rejects unsafe paths", () => {
    const signed = signS3PutRequest(input);
    expect(signed.url).toBe("https://s3.example.test/photos/media/a%20b.png");
    expect(signed.headers.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=test-id/20260102/auto/s3/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=21794de2fbb010da365c6b8835cd27b80a3592e43dc4c814d0c17276962670c9",
    );
    for (const key of ["../foo", "a/../b", "/foo", "a\nb", "a\\b"])
      expect(() => signS3PutRequest({ ...input, key })).toThrow();
  });
  it("uploads signed bytes, rejects provider errors and isolates memory copies", async () => {
    const blob = {
      tenantId,
      storageKey: input.key,
      mimeType: "image/png",
      bytes: new Uint8Array(input.body),
    } as const;
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response("private", { status: 403 }));
    const storage = createS3MediaStorage({ ...s3, clock: { now: () => now }, fetchImpl });
    await storage.putMediaBlob(blob);
    const signed = signS3PutRequest(input);
    expect(fetchImpl).toHaveBeenCalledWith(
      signed.url,
      expect.objectContaining({ method: "PUT", headers: signed.headers, body: blob.bytes }),
    );
    await expect(storage.putMediaBlob(blob)).rejects.toThrow(/^S3 upload failed \(HTTP 403\)$/);
    const memory = createInMemoryMediaStorage();
    await memory.putMediaBlob(blob);
    blob.bytes.fill(0);
    expect(memory.listKeys()).toEqual([input.key]);
    expect(memory.get(input.key)?.bytes).toEqual(new Uint8Array(input.body));
  });
});

it("runs one bounded poll, publishes overdue reviews and upserts daily sessions across PG18 tenants", async () => {
  const w = await createWorld();
  try {
    const mailProvider = new CaptureMailProvider();
    const deps = composeReviewsApp(w.pool, config, w.clock, { mailProvider });
    const profile = JSON.parse(
      readFileSync(
        new URL("../../examples/northwind-goods.reviews-profile.json", import.meta.url),
        "utf8",
      ),
    );
    const ids = [
      (await deps.core.createTenant({ host: "commerce", shopKey: "worker-commerce-1.example.com" }))
        .id,
      (await deps.core.createTenant({ host: "commerce", shopKey: "worker-commerce-2.example.com" }))
        .id,
    ];
    for (const id of ids) {
      await deps.billing.recordSubscriptionUpdate(id, { planTier: "growth", status: "active" });
      const plan = await deps.core.planProfile(id, profile);
      await deps.core.applyProfile(id, profile, plan, lead);
      await deps.core.submitReview(id, reviewInput());
      await deps.requests.recordOrderCreated(id, {
        orderId: "order-2",
        customerId: "cust-2",
        email: "test@example.org",
        displayName: "Buyer",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [{ lineItemId: "item-2", productId: "prod-2", title: "Sample", imageUrl: null }],
      });
      await deps.requests.handleFulfillmentDelivered(id, "order-2");
      await deps.cro.renderBlocks(id, {
        slot: "before_express_checkout",
        cartToken: "cart",
        cartLines: [],
        subtotal: 5000,
        currencyCode: "USD",
      });
    }
    w.clock.advance(14 * DAY);
    const poll = vi.spyOn(deps.requests, "processDueJobs");
    const drainOutbox = vi.fn(async () => 0);
    const runner = createReviewsWorkerRunner({ ...deps, ratingSync: { drainOutbox } });
    const tick = runner.runTick();
    expect(runner.runTick()).toBe(tick);
    await runner.stop();
    expect(await tick).toEqual({
      tenantsProcessed: 2,
      deadlinesPublished: 2,
      requestsProcessed: 2,
      croRollupRows: 2,
      errors: 0,
    });
    expect(poll).toHaveBeenCalledTimes(1);
    expect(mailProvider.sent).toHaveLength(2);
    expect(drainOutbox).toHaveBeenCalledTimes(2);
    expect((await runner.runTick()).deadlinesPublished).toBe(0);
    for (const id of ids) {
      expect(
        (
          await w.pool.query("select sessions from checkout_cro_daily_rollup where tenant_id=$1", [
            id,
          ])
        ).rows,
      ).toEqual([{ sessions: 1 }]);
      expect(
        (await w.pool.query("select state from review where tenant_id=$1", [id])).rows,
      ).toEqual([{ state: "published" }]);
    }
  } finally {
    await w.close();
  }
});

it("refuses an admin HMAC nonce that another app instance on the same database accepted", async () => {
  const w = await createWorld();
  const otherPool = new TestPool({ connectionString: w.pool.options.connectionString, max: 2 });
  try {
    const id = (await w.tenant()).id;
    const first = createReviewsAppHandler(composeReviewsApp(w.pool, config, w.clock));
    const second = createReviewsAppHandler(composeReviewsApp(otherPool, config, w.clock));
    const nonce = `cluster-${randomUUID()}`;
    const signed = () =>
      new Request(env.APP_BASE_URL + fields.pathnameAndQuery, {
        headers: {
          "X-Archway-Actor": lead.id,
          "X-Archway-Actor-Kind": "person",
          "X-Archway-Role": lead.role,
          "X-Archway-Tenant": id,
          "X-Archway-Timestamp": String(timestamp),
          "X-Archway-Nonce": nonce,
          "X-Archway-Admin-Signature": signAdminS2SRequest({ ...fields, tenantId: id, nonce }),
        },
      });
    expect((await first(signed())).status).toBe(200);
    const replay = await second(signed());
    expect(replay.status).toBe(401);
    expect(await replay.json()).toEqual({ error: "nonce_replayed" });
  } finally {
    await otherPool.end();
    await w.close();
  }
});

it("serves health, readiness, discovery and both admin credentials on a real listener", async () => {
  const w = await createWorld();
  const deps = composeReviewsApp(w.pool, config, w.clock);
  const http = createNodeReviewsServer({
    ...deps,
    port: 0,
    host: "127.0.0.1",
    authenticateAdmin: createAdminAuthenticator({
      adminHmacSecret: fields.secret,
      clock: w.clock,
      oauth,
    }),
  });
  try {
    const id = (await w.tenant()).id;
    const { port } = await http.start();
    const get = (path: string, headers?: Record<string, string>) =>
      fetch(`http://127.0.0.1:${port}` + path, headers ? { headers } : {});
    for (const path of ["/healthz", "/api/ready", "/readyz"])
      expect((await get(path)).status).toBe(200);
    expect(await (await get("/.well-known/oauth-protected-resource")).json()).toEqual({
      resource: env.APP_BASE_URL,
      authorization_servers: [oauth.issuer],
      bearer_methods_supported: ["header"],
      scopes_supported: [],
    });
    const path = fields.pathnameAndQuery;
    expect((await get(path)).status).toBe(401);
    expect(
      (
        await get(path, {
          "X-Archway-Actor": lead.id,
          "X-Archway-Actor-Kind": "person",
          "X-Archway-Role": lead.role,
          "X-Archway-Tenant": id,
          "X-Archway-Timestamp": String(timestamp),
          "X-Archway-Admin-Signature": signAdminS2SRequest({ ...fields, tenantId: id }),
        })
      ).status,
    ).toBe(200);
    expect((await get(path, { authorization: bearer({ tenant_id: id }) })).status).toBe(200);
    expect(
      (await get(path, { authorization: bearer({ tenant_id: id, actor_kind: undefined }) })).status,
    ).toBe(401);
    const oversized = await fetch(`http://127.0.0.1:${port}/v1/mcp`, {
      method: "POST",
      body: Buffer.alloc(12 * 1024 * 1024 + 1),
    });
    expect(oversized.status).toBe(413);
    const stream = new ReadableStream({
      start(controller) {
        for (let i = 0; i < 13; i++) controller.enqueue(new Uint8Array(1024 * 1024));
        controller.close();
      },
    });
    const init = {
      method: "POST",
      body: stream,
      duplex: "half",
      headers: { connection: "close" },
    } as const;
    expect((await fetch(`http://127.0.0.1:${port}/v1/mcp`, init)).status).toBe(413);
    vi.spyOn(w.pool, "query").mockRejectedValueOnce(new Error("offline"));
    expect((await get("/api/ready")).status).toBe(503);
  } finally {
    await http.close();
    await w.close();
  }
  expect(http.server.listening).toBe(false);
});

it("runs the native Node migration CLI against a migrated test database", async () => {
  const w = await createWorld();
  try {
    const output = execFileSync(process.execPath, ["scripts/migrate.ts"], {
      encoding: "utf8",
      env: { ...process.env, DATABASE_URL: w.pool.options.connectionString },
    });
    expect(JSON.parse(output)).toEqual({ applied: [] });
  } finally {
    await w.close();
  }
});

it("starts the production entrypoint and exits cleanly on SIGTERM", async () => {
  const w = await createWorld();
  try {
    const host = "127.0.0.1";
    const probe = createServer();
    probe.listen(0, host);
    await once(probe, "listening");
    const address = probe.address();
    probe.close();
    await once(probe, "close");
    if (!address || typeof address === "string") throw new Error("No port");
    const child = spawn(process.execPath, ["src/runtime/server.ts"], {
      env: {
        ...env,
        HOST: host,
        PORT: String(address.port),
        DATABASE_URL: w.pool.options.connectionString,
      },
      stdio: "ignore",
      timeout: 10000,
    });
    const exit = once(child, "exit");
    try {
      await vi.waitFor(
        async () => {
          const res = await fetch(`http://${host}:${address.port}/readyz`, {
            headers: { connection: "close" },
          });
          expect(res.status).toBe(200);
        },
        { timeout: 5000 },
      );
    } finally {
      child.kill("SIGTERM");
      expect(await exit).toEqual([0, null]);
    }
  } finally {
    await w.close();
  }
});

const CLUSTER_READ_LIMIT = 12;

const clusterReviewBody = (n: number) =>
  JSON.stringify({
    productId: "cluster-product",
    rating: 5,
    body: `Cluster review ${n}: arrived quickly and works exactly as described.`,
  });

it("serves from two HTTP workers that share the port and each rate limit, and drains an in-flight request on SIGTERM", async () => {
  const w = await createWorld();
  const mediaDir = mkdtempSync(join(tmpdir(), "reviews-cluster-media-"));
  try {
    const tenant = await w.tenant("cluster.myshopify.com");
    const host = "127.0.0.1";
    const probe = createServer();
    probe.listen(0, host);
    await once(probe, "listening");
    const address = probe.address();
    probe.close();
    await once(probe, "close");
    if (!address || typeof address === "string") throw new Error("No port");
    const origin = `http://${host}:${address.port}`;
    const child = spawn(process.execPath, ["src/runtime/server.ts"], {
      env: {
        ...env,
        HOST: host,
        PORT: String(address.port),
        DATABASE_URL: w.pool.options.connectionString,
        HTTP_WORKERS: "2",
        MEDIA_STORAGE_DIR: mediaDir,
        TRUST_PROXY_HOPS: "1",
        PUBLIC_READ_RATE_LIMIT_PER_MINUTE: String(CLUSTER_READ_LIMIT),
      },
      stdio: "ignore",
      timeout: 30000,
    });
    const exit = once(child, "exit");
    try {
      await vi.waitFor(
        async () => {
          const res = await fetch(`${origin}/readyz`, { headers: { connection: "close" } });
          expect(res.status).toBe(200);
        },
        { timeout: 10000 },
      );
      const statuses: number[] = [];
      for (let n = 0; n < 12; n++) {
        const res = await fetch(`${origin}/v1/${tenant.publicKey}/reviews`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            connection: "close",
            "x-forwarded-for": "203.0.113.8",
          },
          body: clusterReviewBody(n),
        });
        statuses.push(res.status);
      }
      expect(statuses).toEqual([...Array.from({ length: 10 }, () => 201), 429, 429]);

      const untilNextMinute = 60_000 - (Date.now() % 60_000);
      if (untilNextMinute < 5000) {
        await new Promise((resolve) => setTimeout(resolve, untilNextMinute + 100));
      }
      const readPaths = [
        `/v1/${tenant.publicKey}/products/cluster-product/reviews`,
        `/v1/public/${tenant.publicKey}/products/cluster-product/qa`,
        `/v1/public/${tenant.publicKey}/products/cluster-product/group-rollup`,
        "/v1/pk_cluster_unknown/products/cluster-product/reviews",
      ];
      const read = (n: number, forwardedFor: string) =>
        fetch(origin + readPaths[n % readPaths.length], {
          headers: { connection: "close", "x-forwarded-for": forwardedFor },
        });
      const reads: Response[] = [];
      for (let n = 0; n < 2 * CLUSTER_READ_LIMIT + 4; n++) {
        reads.push(await read(n, "203.0.113.8"));
      }
      expect(reads.map((res) => res.status === 429)).toEqual([
        ...Array.from({ length: CLUSTER_READ_LIMIT }, () => false),
        ...Array.from({ length: CLUSTER_READ_LIMIT + 4 }, () => true),
      ]);
      expect(reads.slice(0, 3).map((res) => res.status)).toEqual([200, 200, 200]);
      for (const refused of reads.slice(CLUSTER_READ_LIMIT)) {
        expect(refused.headers.get("cache-control")).toBe("no-store");
        expect(refused.headers.get("access-control-allow-origin")).toBe("*");
        expect(refused.headers.get("retry-after")).toMatch(/^([1-9]|[1-5]\d|6[01])$/);
      }
      expect((await read(0, "198.51.100.1, 203.0.113.8")).status).toBe(429);
      expect((await read(0, "203.0.113.10")).status).toBe(200);

      const late = Buffer.from(clusterReviewBody(99));
      const held = httpRequest({
        host,
        port: address.port,
        method: "POST",
        path: `/v1/${tenant.publicKey}/reviews`,
        headers: {
          "content-type": "application/json",
          "content-length": late.length,
          "x-forwarded-for": "203.0.113.9",
        },
      });
      const answered = new Promise<number>((resolve, reject) => {
        held.on("response", (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode ?? 0));
        });
        held.on("error", reject);
      });
      await new Promise<void>((resolve) => held.write(late.subarray(0, 10), () => resolve()));
      await new Promise((resolve) => setTimeout(resolve, 200));
      child.kill("SIGTERM");
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(child.exitCode).toBeNull();
      held.end(late.subarray(10));
      expect(await answered).toBe(201);
    } finally {
      child.kill("SIGTERM");
      expect(await exit).toEqual([0, null]);
    }
  } finally {
    rmSync(mediaDir, { recursive: true, force: true });
    await w.close();
  }
});

it("counts the syndication deliveries claimed during a tenant redaction in the tick summary", async () => {
  const w = await createWorld();
  try {
    const { id } = await w.tenant("worker-redact.myshopify.com");
    await w.pool.query(
      "update tenant set uninstalled_at = $2, redact_requested_at = $2 where id = $1",
      [id, w.clock.now()],
    );
    const claims = [2, 3];
    const stages: string[] = [];
    const runner = createReviewsWorkerRunner({
      pool: w.pool,
      clock: w.clock,
      core: {
        sweepDeadlines: async () => [],
        processTenantRedaction: async (redacting, options) => {
          await options?.dispatchSyndicationRemovals?.();
          return w.core.processTenantRedaction(redacting, { maxBatches: 0 });
        },
      },
      cro: { refreshDailyRollups: async () => ({ upsertedRows: 0 }) },
      requests: null,
      retailSyndicationDelivery: {
        dispatchDueDeliveries: async () => {
          const claimed = claims.shift();
          if (claimed === undefined) throw new Error("partner down");
          return { claimed, delivered: claimed, retried: 0, deadLettered: 0 };
        },
      },
      onError: ({ stage }) => stages.push(stage),
    });

    expect(await runner.runTick()).toMatchObject({ retailSyndicationClaimed: 5, errors: 0 });
    await w.pool.query("update tenant set redacted_at = null where id = $1", [id]);
    expect(await runner.runTick()).toMatchObject({ errors: 2 });
    expect(stages).toEqual(["retailSyndication", "retailSyndication"]);
  } finally {
    await w.close();
  }
});

it("clears a stored buyer address only after no review email needs it", async () => {
  const w = await createWorld();
  try {
    const { id } = await w.tenant("worker-retention.myshopify.com");
    const { id: other } = await w.tenant("worker-retention-2.myshopify.com");
    const now = w.clock.now();
    const ago = (days: number) => new Date(now.getTime() - days * DAY);
    type Order = {
      age: number;
      shipped?: boolean;
      cancelled?: boolean;
      requests?: readonly [step: string, state: string, sentDaysAgo: number | null][];
    };
    const add = async (tenantId: string, orderId: string, order: Order) => {
      const { age, shipped = true, cancelled = false, requests = [] } = order;
      await w.pool.query(
        `insert into review_request_order (tenant_id, order_id, email_hmac, email_key_id,
           recipient_email_enc, recipient_email_enc_key_id, fulfilled_at, cancelled_at,
           created_at, updated_at)
         values ($1, $2, 'hash', 'k1', 'sealed', 'k1', $4, $5, $3, $3)`,
        [tenantId, orderId, ago(age), shipped ? ago(age) : null, cancelled ? ago(age) : null],
      );
      for (const [step, state, sent] of requests)
        await w.pool.query(
          `insert into request (tenant_id, order_id, step, state, exit_reason, sent_at)
           values ($1, $2, $3, $4, $5, $6)`,
          [
            tenantId,
            orderId,
            step,
            state,
            state === "not_requested" ? "no_consent" : null,
            sent === null ? null : ago(sent),
          ],
        );
    };
    const clear: Record<string, Order> = {
      "sent-91-days-ago": { age: 120, requests: [["first", "sent", 91]] },
      "never-emailed": { age: 91, requests: [["first", "not_requested", null]] },
      "cancelled-before-shipping": { age: 91, shipped: false, cancelled: true },
      "waiting-over-a-year": {
        age: 366,
        shipped: false,
        requests: [["first", "waiting_for_trigger", null]],
      },
    };
    const keep: Record<string, Order> = {
      "sent-89-days-ago": { age: 300, requests: [["first", "sent", 89]] },
      "reminder-due": {
        age: 120,
        requests: [
          ["first", "sent", 91],
          ["reminder", "scheduled", null],
        ],
      },
      "reminder-sent-recently": {
        age: 120,
        requests: [
          ["first", "sent", 100],
          ["reminder", "sent", 80],
        ],
      },
      "not-shipped": { age: 200, shipped: false },
      "new-order": { age: 89 },
    };
    for (const [orderId, order] of Object.entries({ ...clear, ...keep }))
      await add(id, orderId, order);
    await add(other, "uninstalled-store", { age: 91 });
    await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [other, now]);

    const runner = createReviewsWorkerRunner({
      pool: w.pool,
      clock: w.clock,
      core: { sweepDeadlines: async () => [] },
      cro: { refreshDailyRollups: async () => ({ upsertedRows: 0 }) },
      requests: null,
    });
    expect(await runner.runTick()).toMatchObject({ recipientEmailsCleared: 5, errors: 0 });
    const { rows } = await w.pool.query<{ orderId: string; hash: string }>(
      `select order_id as "orderId", email_hmac as hash from review_request_order
       where recipient_email_enc is not null and recipient_email_enc_key_id is not null`,
    );
    expect(rows.map(({ orderId }) => orderId).toSorted()).toEqual(Object.keys(keep).toSorted());
    const hashes = await w.pool.query(
      "select 1 from review_request_order where email_hmac is distinct from 'hash'",
    );
    expect(hashes.rowCount).toBe(0);

    // Once a day for each store: a second tick on the same day finds nothing to do.
    await add(id, "added-later", { age: 91 });
    expect((await runner.runTick()).recipientEmailsCleared).toBeUndefined();
    w.clock.advance(2 * DAY);
    // The new order, plus the two that are now 91 days old.
    expect((await runner.runTick()).recipientEmailsCleared).toBe(3);
  } finally {
    await w.close();
  }
});
