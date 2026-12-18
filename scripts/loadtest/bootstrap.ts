import { CaptureMailProvider } from "@archwayai/sender-port";
import { generateKeyPairSync, randomBytes, type KeyObject } from "node:crypto";
import { once } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { systemClock } from "../../src/domain/deadline.ts";
import { parseRuntimeConfig, type RuntimeConfig } from "../../src/runtime/config.ts";
import {
  composeReviewsApp,
  createNodeReviewsServer,
  databaseRoleProblems,
} from "../../src/runtime/server.ts";
import { createRatingSyncService, type RatingSyncService } from "../../src/service/rating-sync.ts";
import type { SyndicationHttpRequest } from "../../src/service/retail-syndication-delivery.ts";
import { createMemoryBillingProvider } from "../../src/service/webhooks-and-billing.ts";
import { createReviewsWorkerRunner } from "../../src/service/worker-runner.ts";
import { migrate } from "../../src/store/migrate.ts";

const APP_ROLE = "reviews_app";
const PUBLIC_PARTNER_IP = "93.184.216.34";
const MIGRATIONS_DIR = fileURLToPath(new URL("../../migrations/", import.meta.url));
const GRANT_SCRIPT = fileURLToPath(new URL("../grant-app-role.sql", import.meta.url));
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

export type ReviewsDeps = ReturnType<typeof composeReviewsApp>;
export type WorkerRunner = ReturnType<typeof createReviewsWorkerRunner>;

export interface LoadtestSecrets {
  readonly adminHmac: string;
  readonly shopifyClientId: string;
  readonly shopifyClientSecret: string;
  readonly commerceClientId: string;
  readonly commerceClientSecret: string;
  readonly sesWebhook: string;
  readonly oauthIssuer: string;
  readonly oauthAudience: string;
  readonly oauthKeyId: string;
  readonly oauthPrivateKey: KeyObject;
}

export interface OutboundLog {
  readonly syndication: SyndicationHttpRequest[];
  outboundWebhooks: number;
  hostMetafieldWrites: number;
  widgetMetafieldWrites: number;
  cdnPurges: number;
  storefrontRevalidations: number;
  readonly blockedFetches: string[];
  readonly workerErrors: string[];
}

export interface Database {
  readonly name: string;
  readonly ownerUrl: string;
  readonly appUrl: string;
  readonly owner: pg.Pool;
  readonly migrationsApplied: number;
  readonly migrationFiles: number;
  readonly serverVersion: string;
  drop(): Promise<void>;
}

export interface Environment {
  readonly database: Database;
  readonly env: Readonly<Record<string, string>>;
  readonly config: RuntimeConfig;
  readonly secrets: LoadtestSecrets;
  readonly appPool: pg.Pool;
  readonly deps: ReviewsDeps;
  readonly worker: WorkerRunner;
  readonly outbound: OutboundLog;
  readonly port: number;
  readonly roleProblems: readonly string[];
  readonly poolMax: number;
  close(): Promise<void>;
}

async function freePort(): Promise<number> {
  const probe = createTcpServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const address = probe.address();
  probe.close();
  await once(probe, "close");
  if (!address || typeof address === "string") throw new Error("No free TCP port");
  return address.port;
}

function withDatabase(url: string, database: string, user?: string, password?: string): string {
  const next = new URL(url);
  next.pathname = `/${database}`;
  if (user !== undefined) {
    next.username = user;
    next.password = password ?? "";
  }
  return next.toString();
}

async function ensureAppRole(admin: pg.Client): Promise<{ password: string; undo: string | null }> {
  const { rows } = await admin.query<{
    rolcanlogin: boolean;
    rolsuper: boolean;
    rolbypassrls: boolean;
  }>("select rolcanlogin, rolsuper, rolbypassrls from pg_roles where rolname = $1", [APP_ROLE]);
  const existing = rows[0];
  if (!existing) {
    const password = randomBytes(24).toString("hex");
    await admin.query(
      `create role ${APP_ROLE} login password '${password}'
         nosuperuser nocreatedb nocreaterole noinherit nobypassrls`,
    );
    return { password, undo: `drop role if exists ${APP_ROLE}` };
  }
  if (existing.rolsuper || existing.rolbypassrls) {
    throw new Error(`Role ${APP_ROLE} exists with rolsuper or rolbypassrls. Refusing to use it.`);
  }
  const password = process.env.LOADTEST_APP_ROLE_PASSWORD ?? "";
  if (existing.rolcanlogin) return { password, undo: null };
  await admin.query(`alter role ${APP_ROLE} login`);
  return { password, undo: `alter role ${APP_ROLE} nologin` };
}

export async function createThrowawayDatabase(bootstrapUrl: string): Promise<Database> {
  const name = `reviews_loadtest_${process.pid}_${Date.now()}`;
  const admin = new pg.Client({ connectionString: bootstrapUrl });
  await admin.connect();
  let role: { password: string; undo: string | null };
  try {
    const { rows } = await admin.query<{ rolsuper: boolean }>(
      "select rolsuper from pg_roles where rolname = current_user",
    );
    if (!rows[0]?.rolsuper) throw new Error("--database-url must connect as a superuser");
    role = await ensureAppRole(admin);
    await admin.query(`create database ${name}`);
  } finally {
    await admin.end();
  }
  const ownerUrl = withDatabase(bootstrapUrl, name);
  const owner = new pg.Pool({ connectionString: ownerUrl, max: 6 });
  let dropped = false;
  owner.on("error", (error: Error & { code?: string }) => {
    if (dropped && error.code === "57P01") return;
    throw error;
  });
  async function drop() {
    if (dropped) return;
    dropped = true;
    await owner.end().catch(() => {});
    const cleanup = new pg.Client({ connectionString: bootstrapUrl });
    await cleanup.connect();
    try {
      await cleanup.query(`drop database if exists ${name} with (force)`);
      if (role.undo) await cleanup.query(role.undo).catch(() => {});
    } finally {
      await cleanup.end();
    }
  }
  try {
    const migrationFiles = readdirSync(MIGRATIONS_DIR).filter((file) => file.endsWith(".sql"));
    const migrated = await migrate(owner, MIGRATIONS_DIR);
    await owner.query(readFileSync(GRANT_SCRIPT, "utf8"));
    const version = await owner.query<{ version: string }>(
      "select current_setting('server_version') as version",
    );
    return {
      name,
      ownerUrl,
      appUrl: withDatabase(bootstrapUrl, name, APP_ROLE, role.password),
      owner,
      migrationsApplied: migrated.applied.length,
      migrationFiles: migrationFiles.length,
      serverVersion: version.rows[0]?.version ?? "unknown",
      drop,
    };
  } catch (error) {
    await drop();
    throw error;
  }
}

function installOutboundGuard(blocked: string[]): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw);
    if (LOOPBACK_HOSTS.has(url.hostname)) return original(input, init);
    blocked.push(`${url.origin}${url.pathname}`);
    return Promise.reject(new Error("Loadtest refuses non-loopback fetch"));
  };
  return () => {
    globalThis.fetch = original;
  };
}

async function serveJwks(keys: readonly object[]) {
  const server = createHttpServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ keys }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("JWKS listener has no port");
  return {
    url: `http://127.0.0.1:${address.port}/jwks.json`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const randomSecret = () => randomBytes(32).toString("base64url");

export async function bootEnvironment(database: Database): Promise<Environment> {
  const port = await freePort();
  const oauthKeys = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const oauthKeyId = "loadtest-rs256";
  const jwks = await serveJwks([
    { ...oauthKeys.publicKey.export({ format: "jwk" }), kid: oauthKeyId, alg: "RS256", use: "sig" },
  ]);
  const secrets: LoadtestSecrets = {
    adminHmac: randomSecret(),
    shopifyClientId: "loadtest-shopify-app",
    shopifyClientSecret: randomSecret(),
    commerceClientId: "loadtest-commerce-client",
    commerceClientSecret: randomSecret(),
    sesWebhook: randomSecret(),
    oauthIssuer: "https://issuer.loadtest.invalid/",
    oauthAudience: `http://127.0.0.1:${port}`,
    oauthKeyId,
    oauthPrivateKey: oauthKeys.privateKey,
  };
  const env: Record<string, string> = {
    DATABASE_URL: database.appUrl,
    HOST: "127.0.0.1",
    PORT: String(port),
    APP_BASE_URL: `http://127.0.0.1:${port}`,
    KEYRING_JSON: JSON.stringify({ lt1: randomBytes(32).toString("base64") }),
    KEYRING_PRIMARY_KEY_ID: "lt1",
    CHECKOUT_SIGNING_SECRET: randomSecret(),
    SENDER_HMAC_SECRET: randomSecret(),
    ADMIN_HMAC_SECRET: secrets.adminHmac,
    OAUTH_ISSUER_URL: secrets.oauthIssuer,
    OAUTH_JWKS_URL: jwks.url,
    OAUTH_AUDIENCE: secrets.oauthAudience,
    SHOPIFY_CLIENT_ID: secrets.shopifyClientId,
    SHOPIFY_CLIENT_SECRET: secrets.shopifyClientSecret,
    COMMERCE_CLIENT_ID: secrets.commerceClientId,
    COMMERCE_CLIENT_SECRET: secrets.commerceClientSecret,
    COMMERCE_API_ORIGIN: "https://commerce.loadtest.invalid",
    MAIL_PROVIDER: "ses",
    SES_REGION: "us-east-1",
    SES_ACCESS_KEY_ID: "AKIALOADTESTONLY",
    SES_SECRET_ACCESS_KEY: randomSecret(),
    SES_WEBHOOK_SECRET: secrets.sesWebhook,
    REQUIRE_STRICT_DB_ROLE: "true",
    TRUST_PROXY_HOPS: "1",
    WORKER_INTERVAL_MS: "2000",
  };
  const config = parseRuntimeConfig(env);
  const outbound: OutboundLog = {
    syndication: [],
    outboundWebhooks: 0,
    hostMetafieldWrites: 0,
    widgetMetafieldWrites: 0,
    cdnPurges: 0,
    storefrontRevalidations: 0,
    blockedFetches: [],
    workerErrors: [],
  };
  const restoreFetch = installOutboundGuard(outbound.blockedFetches);
  const appPool = new pg.Pool({
    connectionString: config.databaseUrl,
    connectionTimeoutMillis: 5000,
  });
  let closing = false;
  appPool.on("error", () => {
    if (!closing) outbound.workerErrors.push("idle database connection failed");
  });
  try {
    const roleProblems = await databaseRoleProblems(appPool, { video: false });
    if (config.requireStrictDbRole && roleProblems.length > 0) {
      throw new Error(`REQUIRE_STRICT_DB_ROLE refused startup. ${roleProblems.join(" ")}`);
    }
    let ratingSync: RatingSyncService | undefined;
    const drainOutbox: RatingSyncService["drainOutbox"] = (tenantId, options) => {
      if (!ratingSync) throw new Error("Rating sync is not composed yet");
      return ratingSync.drainOutbox(tenantId, options);
    };
    const deps = composeReviewsApp(appPool, config, systemClock, {
      mailProvider: new CaptureMailProvider(),
      billingProvider: createMemoryBillingProvider(),
      ratingSync: { drainOutbox },
      outboundWebhookResolveHostIps: async () => [PUBLIC_PARTNER_IP],
      outboundWebhookTransport: async () => {
        outbound.outboundWebhooks += 1;
        return { status: 200 };
      },
      retailSyndicationResolveHostIps: async () => [PUBLIC_PARTNER_IP],
      retailSyndicationTransport: async (request) => {
        outbound.syndication.push(request);
        return { status: 200 };
      },
    });
    ratingSync = createRatingSyncService({
      pool: appPool,
      clock: deps.clock,
      core: deps.core,
      writeHostMetafields: async () => {
        outbound.hostMetafieldWrites += 1;
      },
      writeWidgetMetafield: async () => {
        outbound.widgetMetafieldWrites += 1;
      },
      purgeCdn: async () => {
        outbound.cdnPurges += 1;
      },
      revalidateStorefront: async () => {
        outbound.storefrontRevalidations += 1;
      },
    });
    const http = createNodeReviewsServer(deps);
    const worker = createReviewsWorkerRunner({
      pool: appPool,
      clock: deps.clock,
      core: deps.core,
      cro: deps.cro,
      requests: deps.requests,
      outboundWebhooks: deps.outboundWebhooks,
      incentives: deps.incentives,
      retailSyndicationDelivery: deps.retailSyndicationDelivery,
      ratingSync: { drainOutbox },
      deleteHostGrant: deps.deleteHostGrant,
      onError: ({ stage }) => outbound.workerErrors.push(stage),
    });
    await http.start();
    return {
      database,
      env,
      config,
      secrets,
      appPool,
      deps,
      worker,
      outbound,
      port,
      roleProblems,
      poolMax: appPool.options.max ?? 10,
      async close() {
        closing = true;
        await Promise.allSettled([worker.stop(), http.close(), jwks.close()]);
        await appPool.end().catch(() => {});
        restoreFetch();
      },
    };
  } catch (error) {
    await appPool.end().catch(() => {});
    await jwks.close();
    restoreFetch();
    throw error;
  }
}
