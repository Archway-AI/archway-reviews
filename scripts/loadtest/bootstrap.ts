import { CaptureMailProvider } from "@archwayai/sender-port";
import { generateKeyPairSync, randomBytes, type KeyObject } from "node:crypto";
import { once } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { performance, type EventLoopUtilization } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import pg from "pg";
import type { SharedRateLimit } from "../../src/api/rate-limit.ts";
import { systemClock } from "../../src/domain/deadline.ts";
import { parseRuntimeConfig, type RuntimeConfig } from "../../src/runtime/config.ts";
import { startHttpCluster } from "../../src/runtime/http-cluster.ts";
import {
  composeReviewsApp,
  createNodeReviewsServer,
  databaseRoleProblems,
} from "../../src/runtime/server.ts";
import { createRatingSyncService, type RatingSyncService } from "../../src/service/rating-sync.ts";
import type { SyndicationHttpRequest } from "../../src/service/retail-syndication-delivery.ts";
import { createMemoryBillingProvider } from "../../src/service/webhooks-and-billing.ts";
import { createReviewsWorkerRunner } from "../../src/service/worker-runner.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { migrate } from "../../src/store/migrate.ts";
import { tenantInstall } from "../../src/store/setup-status.ts";
import type { CleanupStack } from "./cleanup.ts";
import { WEBHOOK_STORM_FIXTURE } from "./fixtures.ts";

const APP_ROLE = "reviews_app";
const PUBLIC_PARTNER_IP = "93.184.216.34";
const MIGRATIONS_DIR = fileURLToPath(new URL("../../migrations/", import.meta.url));
const GRANT_SCRIPT = fileURLToPath(new URL("../grant-app-role.sql", import.meta.url));
const HTTP_WORKER_SCRIPT = fileURLToPath(new URL("./http-worker.ts", import.meta.url));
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

const OUTBOUND_COUNTERS = [
  "outboundWebhooks",
  "hostMetafieldWrites",
  "widgetMetafieldWrites",
  "cdnPurges",
  "storefrontRevalidations",
] as const;
type OutboundCounter = (typeof OUTBOUND_COUNTERS)[number];

/** What a serving process did towards the outside. An HTTP worker reports each one to the harness. */
export type OutboundEvent =
  | { readonly kind: "count"; readonly counter: OutboundCounter }
  | { readonly kind: "syndication"; readonly request: SyndicationHttpRequest }
  | { readonly kind: "blockedFetch"; readonly url: string }
  | { readonly kind: "workerError"; readonly stage: string };

export type OutboundSink = (event: OutboundEvent) => void;

/** One HTTP worker's cumulative event loop times and resident memory, sent once a second. */
export interface WorkerVitals {
  readonly loop: EventLoopUtilization;
  readonly rssBytes: number;
}

export type HttpWorkerMessage =
  | { readonly type: "loadtest.outbound"; readonly event: OutboundEvent }
  | ({ readonly type: "loadtest.vitals" } & WorkerVitals);

function isHttpWorkerMessage(message: unknown): message is HttpWorkerMessage {
  if (typeof message !== "object" || message === null) return false;
  const { type } = message as { type?: unknown };
  return type === "loadtest.outbound" || type === "loadtest.vitals";
}

function recordInto(log: OutboundLog): OutboundSink {
  return (event) => {
    switch (event.kind) {
      case "count":
        log[event.counter] += 1;
        return;
      case "syndication":
        log.syndication.push(event.request);
        return;
      case "blockedFetch":
        log.blockedFetches.push(event.url);
        return;
      case "workerError":
        log.workerErrors.push(event.stage);
    }
  };
}

export interface Database {
  readonly name: string;
  readonly appRole: string;
  readonly ownerUrl: string;
  readonly appUrl: string;
  readonly owner: pg.Pool;
  readonly poolErrors: readonly string[];
  readonly migrationsApplied: number;
  readonly migrationFiles: number;
  readonly serverVersion: string;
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
  /** Application connections all serving processes may hold together. */
  readonly poolMax: number;
  /** HTTP worker processes behind the port. 1 serves from the harness process itself. */
  readonly httpWorkers: number;
  /** Cumulative event loop times of each process that serves HTTP. */
  serverLoops(): EventLoopUtilization[];
  /** Resident memory of the HTTP worker processes. 0 when the harness serves. */
  httpWorkerRssBytes(): number;
  readonly cleanup: CleanupStack;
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
  if (user !== undefined && password !== undefined) {
    next.username = user;
    next.password = password;
  }
  return next.toString();
}

export interface AdminConnection {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  end(): Promise<void>;
}

export type AdminConnect = () => Promise<AdminConnection>;

export interface ThrowawayNames {
  readonly database: string;
  readonly role: string;
  readonly password: string;
}

const leaveConnectionLossToTheRejectedQuery = () => {};

async function connectAdmin(bootstrapUrl: string): Promise<AdminConnection> {
  const client = new pg.Client({ connectionString: bootstrapUrl });
  client.on("error", leaveConnectionLossToTheRejectedQuery);
  await client.connect();
  return { query: (text, values) => client.query(text, values), end: () => client.end() };
}

async function withAdmin<T>(
  connect: AdminConnect,
  work: (admin: AdminConnection) => Promise<T>,
): Promise<T> {
  const admin = await connect();
  try {
    return await work(admin);
  } finally {
    await admin.end();
  }
}

export async function provisionCluster(
  connect: AdminConnect,
  names: ThrowawayNames,
  cleanup: CleanupStack,
): Promise<void> {
  const asAdmin = (statement: string) => () =>
    withAdmin(connect, (admin) => admin.query(statement));
  await withAdmin(connect, async (admin) => {
    const self = await admin.query("select rolsuper from pg_roles where rolname = current_user");
    if (self.rows[0]?.rolsuper !== true) {
      throw new Error("--database-url must connect as a superuser");
    }
    const app = await admin.query(
      "select rolsuper, rolbypassrls from pg_roles where rolname = $1",
      [APP_ROLE],
    );
    const existing = app.rows[0];
    if (existing && (existing.rolsuper !== false || existing.rolbypassrls !== false)) {
      throw new Error(`Role ${APP_ROLE} exists with rolsuper or rolbypassrls. Refusing to use it.`);
    }
    if (!existing) {
      await cleanup.acquire(
        `role ${APP_ROLE}`,
        () =>
          admin.query(
            `create role ${APP_ROLE} nologin nosuperuser nocreatedb nocreaterole noinherit nobypassrls`,
          ),
        asAdmin(`drop role if exists ${APP_ROLE}`),
      );
    }
    await cleanup.acquire(
      `role ${names.role}`,
      () =>
        admin.query(
          `create role ${names.role} login nosuperuser nocreatedb nocreaterole nobypassrls inherit
         password '${names.password}'`,
        ),
      asAdmin(`drop role if exists ${names.role}`),
    );
    await admin.query(`grant ${APP_ROLE} to ${names.role}`);
    await cleanup.acquire(
      `database ${names.database}`,
      () => admin.query(`create database ${names.database}`),
      asAdmin(`drop database if exists ${names.database} with (force)`),
    );
  });
}

export async function createThrowawayDatabase(
  bootstrapUrl: string,
  cleanup: CleanupStack,
): Promise<Database> {
  const run = `${process.pid}_${Date.now()}`;
  const names: ThrowawayNames = {
    database: `reviews_loadtest_${run}`,
    role: `reviews_lt_${run}`,
    password: randomBytes(24).toString("hex"),
  };
  await provisionCluster(() => connectAdmin(bootstrapUrl), names, cleanup);
  const ownerUrl = withDatabase(bootstrapUrl, names.database);
  const owner = new pg.Pool({ connectionString: ownerUrl, max: 6 });
  const poolErrors: string[] = [];
  owner.on("error", (error: Error & { code?: string }) => {
    poolErrors.push(`owner pool idle connection failed: ${error.code ?? error.message}`);
  });
  cleanup.defer("owner pool", () => owner.end());
  const migrationFiles = readdirSync(MIGRATIONS_DIR).filter(
    (file) => file.endsWith(".sql") && file !== "schema.sql",
  );
  const migrated = await migrate(owner, MIGRATIONS_DIR);
  await owner.query(readFileSync(GRANT_SCRIPT, "utf8"));
  const version = await owner.query<{ version: string }>(
    "select current_setting('server_version') as version",
  );
  return {
    name: names.database,
    appRole: names.role,
    ownerUrl,
    appUrl: withDatabase(bootstrapUrl, names.database, names.role, names.password),
    owner,
    poolErrors,
    migrationsApplied: migrated.applied.length,
    migrationFiles: migrationFiles.length,
    serverVersion: version.rows[0]?.version ?? "unknown",
  };
}

export function installOutboundGuard(outbound: OutboundSink): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw);
    if (LOOPBACK_HOSTS.has(url.hostname)) return original(input, init);
    outbound({ kind: "blockedFetch", url: `${url.origin}${url.pathname}` });
    return Promise.reject(new Error("Loadtest refuses non-loopback fetch"));
  };
  return () => {
    globalThis.fetch = original;
  };
}

async function serveJwks(keys: readonly object[], cleanup: CleanupStack): Promise<string> {
  const server = createHttpServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ keys }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.defer(
    "JWKS listener",
    () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  );
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("JWKS listener has no port");
  return `http://127.0.0.1:${address.port}/jwks.json`;
}

const randomSecret = () => randomBytes(32).toString("base64url");

export function createAppPool(config: RuntimeConfig, outbound: OutboundSink): pg.Pool {
  const pool = new pg.Pool({
    connectionString: config.databaseUrl,
    connectionTimeoutMillis: 5000,
    max: config.databasePoolMax,
  });
  pool.on("error", () => {
    outbound({ kind: "workerError", stage: "idle database connection failed" });
  });
  return pool;
}

/**
 * The application with every outward call replaced by a counter. The harness and each HTTP
 * worker compose the same one, so a request behaves the same whichever process serves it.
 */
export function composeLoadtestApp(
  appPool: pg.Pool,
  config: RuntimeConfig,
  outbound: OutboundSink,
  sharedRateLimit?: SharedRateLimit,
) {
  let ratingSync: RatingSyncService | undefined;
  const drainOutbox: RatingSyncService["drainOutbox"] = (tenantId, options) => {
    if (!ratingSync) throw new Error("Rating sync is not composed yet");
    return ratingSync.drainOutbox(tenantId, options);
  };
  const deps = composeReviewsApp(appPool, config, systemClock, {
    mailProvider: new CaptureMailProvider(),
    billingProvider: createMemoryBillingProvider(),
    confirmOrderOwnership: async (tenantId, orderId) => {
      if (orderId !== String(WEBHOOK_STORM_FIXTURE.orderId)) return false;
      const install = await withTenantTransaction(appPool, tenantId, (db) =>
        tenantInstall(db, tenantId),
      );
      return (
        install?.connected === true &&
        install.host === "shopify" &&
        install.shopDomain?.startsWith(`lt-${WEBHOOK_STORM_FIXTURE.tenantLabel}-`) === true
      );
    },
    ratingSync: { drainOutbox },
    outboundWebhookResolveHostIps: async () => [PUBLIC_PARTNER_IP],
    outboundWebhookTransport: async () => {
      outbound({ kind: "count", counter: "outboundWebhooks" });
      return { status: 200 };
    },
    retailSyndicationResolveHostIps: async () => [PUBLIC_PARTNER_IP],
    retailSyndicationTransport: async (request) => {
      outbound({ kind: "syndication", request });
      return { status: 200 };
    },
    ...(sharedRateLimit ? { sharedRateLimit } : {}),
  });
  ratingSync = createRatingSyncService({
    pool: appPool,
    clock: deps.clock,
    core: deps.core,
    writeHostMetafields: async () => outbound({ kind: "count", counter: "hostMetafieldWrites" }),
    writeWidgetMetafield: async () => outbound({ kind: "count", counter: "widgetMetafieldWrites" }),
    purgeCdn: async () => outbound({ kind: "count", counter: "cdnPurges" }),
    revalidateStorefront: async () =>
      outbound({ kind: "count", counter: "storefrontRevalidations" }),
  });
  return { deps, drainOutbox };
}

export async function bootEnvironment(
  database: Database,
  cleanup: CleanupStack,
  httpWorkers = 1,
): Promise<Environment> {
  const port = await freePort();
  const oauthKeys = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const oauthKeyId = "loadtest-rs256";
  const jwksUrl = await serveJwks(
    [
      {
        ...oauthKeys.publicKey.export({ format: "jwk" }),
        kid: oauthKeyId,
        alg: "RS256",
        use: "sig",
      },
    ],
    cleanup,
  );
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
    OAUTH_JWKS_URL: jwksUrl,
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
    PUBLIC_READ_RATE_LIMIT_PER_MINUTE: "600",
    WORKER_INTERVAL_MS: "2000",
    ...(httpWorkers > 1
      ? { HTTP_WORKERS: String(httpWorkers), REVIEWS_DISABLE_BACKGROUND_WORKER: "true" }
      : {}),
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
  const record = recordInto(outbound);
  cleanup.defer("outbound fetch guard", installOutboundGuard(record));
  const appPool = createAppPool(config, record);
  cleanup.defer("application pool", () => appPool.end());
  const roleProblems = await databaseRoleProblems(appPool, { video: false });
  if (config.requireStrictDbRole && roleProblems.length > 0) {
    throw new Error(`REQUIRE_STRICT_DB_ROLE refused startup. ${roleProblems.join(" ")}`);
  }
  const { deps, drainOutbox } = composeLoadtestApp(appPool, config, record);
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
  cleanup.defer("worker runner", () => worker.stop());
  const workerVitals = new Map<number, WorkerVitals>();
  if (httpWorkers === 1) {
    await http.start();
    cleanup.defer("HTTP server", () => http.close());
  } else {
    const workers = await startHttpCluster({
      workers: httpWorkers,
      exec: HTTP_WORKER_SCRIPT,
      envFor: () => env,
      onMessage: (index, message) => {
        if (!isHttpWorkerMessage(message)) return;
        if (message.type === "loadtest.outbound") record(message.event);
        else workerVitals.set(index, { loop: message.loop, rssBytes: message.rssBytes });
      },
      onWorkerLost: (index) => outbound.workerErrors.push(`HTTP worker ${index} exited`),
    });
    cleanup.defer("HTTP workers", async () => {
      await workers.close();
    });
  }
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
    poolMax: config.databasePoolMax * (httpWorkers === 1 ? 1 : httpWorkers + 1),
    httpWorkers,
    serverLoops: () =>
      httpWorkers === 1
        ? [performance.eventLoopUtilization()]
        : [...workerVitals.values()].map((vitals) => vitals.loop),
    httpWorkerRssBytes: () =>
      [...workerVitals.values()].reduce((sum, vitals) => sum + vitals.rssBytes, 0),
    cleanup,
  };
}
