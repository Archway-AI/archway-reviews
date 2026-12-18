import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { Agent, request } from "node:http";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import type { Environment } from "./bootstrap.ts";
import type { Dataset } from "./seed.ts";
import { adminCall, Checks, sleep, type HttpCall, type SuiteResult } from "./support.ts";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SERVER_ENTRY = "src/runtime/server.ts";
const DRAIN_REQUESTS = 20;
const DRAIN_EXIT_LIMIT_MS = 5_000;
const DRAIN_SETTLE_MS = 150;

const secret = () => randomBytes(32).toString("base64url");

function productionEnv(environment: Environment, port: number): Record<string, string> {
  return {
    NODE_ENV: "production",
    DATABASE_URL: environment.database.appUrl,
    HOST: "127.0.0.1",
    PORT: String(port),
    APP_BASE_URL: "https://reviews.loadtest.example.com",
    KEYRING_JSON: environment.env.KEYRING_JSON ?? "",
    KEYRING_PRIMARY_KEY_ID: environment.env.KEYRING_PRIMARY_KEY_ID ?? "",
    CHECKOUT_SIGNING_SECRET: secret(),
    SENDER_HMAC_SECRET: secret(),
    ADMIN_HMAC_SECRET: environment.secrets.adminHmac,
    MEDIA_S3_ENDPOINT: "https://s3.loadtest.example.com",
    MEDIA_S3_BUCKET: "reviews-media-loadtest",
    MEDIA_S3_REGION: "auto",
    MEDIA_S3_ACCESS_KEY_ID: "LOADTESTACCESSKEY",
    MEDIA_S3_SECRET_ACCESS_KEY: secret(),
    WORKER_INTERVAL_MS: "600000",
  };
}

function withRemoteDatabase(env: Record<string, string>, suffix: string): Record<string, string> {
  return {
    ...env,
    DATABASE_URL: `postgresql://reviews_app:${secret()}@db.loadtest.example.com:5432/reviews${suffix}`,
  };
}

function configRefusals(environment: Environment, checks: Checks) {
  const base = productionEnv(environment, 3000);
  const without = (keys: readonly string[]) =>
    Object.fromEntries(Object.entries(base).filter(([key]) => !keys.includes(key)));
  const mediaKeys = Object.keys(base).filter((key) => key.startsWith("MEDIA_S3_"));
  const video = {
    VIDEO_PROVIDER: "cloudflare_stream",
    VIDEO_CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
    VIDEO_CLOUDFLARE_API_TOKEN: secret(),
  };
  const refused: readonly (readonly [string, Record<string, string>])[] = [
    [
      "placeholder ADMIN_HMAC_SECRET (REPLACE_WITH_*)",
      { ...base, ADMIN_HMAC_SECRET: "REPLACE_WITH_32_PLUS_BYTE_SECRET_VALUE_HERE" },
    ],
    [
      "placeholder CHECKOUT_SIGNING_SECRET (CHANGE_ME*)",
      { ...base, CHECKOUT_SIGNING_SECRET: "CHANGE_ME_CHANGE_ME_CHANGE_ME_CHANGE_ME" },
    ],
    [
      "placeholder SENDER_HMAC_SECRET (change_me, lower case)",
      { ...base, SENDER_HMAC_SECRET: "change_me_change_me_change_me_change_me" },
    ],
    [
      "placeholder KEYRING_JSON master key",
      {
        ...base,
        KEYRING_JSON: '{"k1":"REPLACE_WITH_BASE64_MASTER_KEY"}',
        KEYRING_PRIMARY_KEY_ID: "k1",
      },
    ],
    [
      "placeholder DATABASE_URL password",
      { ...base, DATABASE_URL: "postgresql://reviews_app:CHANGE_ME@127.0.0.1:5432/reviews" },
    ],
    [
      "placeholder MEDIA_S3_SECRET_ACCESS_KEY",
      { ...base, MEDIA_S3_SECRET_ACCESS_KEY: "REPLACE_WITH_SECRET_ACCESS_KEY" },
    ],
    ["http:// APP_BASE_URL", { ...base, APP_BASE_URL: "http://reviews.loadtest.example.com" }],
    ["http://localhost APP_BASE_URL", { ...base, APP_BASE_URL: "http://localhost:3000" }],
    ["http://127.0.0.1 MEDIA_S3_ENDPOINT", { ...base, MEDIA_S3_ENDPOINT: "http://127.0.0.1:9000" }],
    [
      "http:// OAUTH_JWKS_URL",
      {
        ...base,
        OAUTH_ISSUER_URL: "https://auth.example.com/",
        OAUTH_JWKS_URL: "http://auth.example.com/jwks.json",
        OAUTH_AUDIENCE: "reviews",
      },
    ],
    [
      "http:// COMMERCE_API_ORIGIN",
      {
        ...base,
        COMMERCE_CLIENT_ID: "commerce-client",
        COMMERCE_CLIENT_SECRET: secret(),
        COMMERCE_API_ORIGIN: "http://commerce.example.com",
      },
    ],
    [
      "http:// VIDEO_CLOUDFLARE_ENDPOINT",
      { ...base, ...video, VIDEO_CLOUDFLARE_ENDPOINT: "http://video.example.com/client/v4" },
    ],
    [
      "http://localhost VIDEO_CLOUDFLARE_ENDPOINT",
      { ...base, ...video, VIDEO_CLOUDFLARE_ENDPOINT: "http://localhost:8787/client/v4" },
    ],
    [
      "http://localhost VIDEO_MUX_ENDPOINT",
      {
        ...base,
        VIDEO_PROVIDER: "mux",
        VIDEO_MUX_TOKEN_ID: "mux-token-id",
        VIDEO_MUX_TOKEN_SECRET: secret(),
        VIDEO_MUX_ENDPOINT: "http://localhost:8788",
      },
    ],
    ["remote DATABASE_URL without sslmode", withRemoteDatabase(base, "")],
    ["remote DATABASE_URL with sslmode=disable", withRemoteDatabase(base, "?sslmode=disable")],
    ["remote DATABASE_URL with sslmode=prefer", withRemoteDatabase(base, "?sslmode=prefer")],
    ["missing MEDIA_S3_* without ALLOW_IN_MEMORY_MEDIA", without(mediaKeys)],
    [
      "missing MEDIA_S3_* with ALLOW_IN_MEMORY_MEDIA=false",
      { ...without(mediaKeys), ALLOW_IN_MEMORY_MEDIA: "false" },
    ],
  ];
  const outcomes: Record<string, string> = {};
  for (const [name, env] of refused) {
    let message = "accepted";
    try {
      parseRuntimeConfig(env);
    } catch (error) {
      message = error instanceof Error ? error.message : "threw";
    }
    outcomes[name] = message;
    const echoed = Object.values(env).some(
      (value) => value.length >= 24 && message.includes(value),
    );
    checks.expect(
      `Production config refuses ${name}`,
      /^Invalid or missing [A-Z0-9_* ().=a-z]+$/.test(message) && !echoed,
      message,
    );
  }
  const accepted: readonly (readonly [string, Record<string, string>])[] = [
    ["loopback database and S3 media", base],
    ["remote database with sslmode=require", withRemoteDatabase(base, "?sslmode=require")],
    ["remote database with sslmode=verify-full", withRemoteDatabase(base, "?sslmode=verify-full")],
    [
      "in-memory media with ALLOW_IN_MEMORY_MEDIA=true",
      { ...without(mediaKeys), ALLOW_IN_MEMORY_MEDIA: "true" },
    ],
  ];
  for (const [name, env] of accepted) {
    let result = "accepted";
    let strict: boolean | undefined;
    try {
      strict = parseRuntimeConfig(env).requireStrictDbRole;
    } catch (error) {
      result = error instanceof Error ? error.message : "threw";
    }
    checks.equal(
      `Production config accepts ${name} and defaults REQUIRE_STRICT_DB_ROLE to true`,
      { result, strict },
      { result: "accepted", strict: true },
    );
  }
  return outcomes;
}

async function freePort(): Promise<number> {
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const address = probe.address();
  probe.close();
  await once(probe, "close");
  if (!address || typeof address === "string") throw new Error("No free TCP port");
  return address.port;
}

interface ServerProcess {
  readonly child: ChildProcess;
  readonly port: number;
  readonly stderr: () => string;
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

function spawnServer(env: Record<string, string>, port: number): ServerProcess {
  const child = spawn(process.execPath, [SERVER_ENTRY], {
    cwd: REPO_ROOT,
    env: { PATH: process.env.PATH ?? "", ...env },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    child.once("exit", (code, signal) => resolve({ code, signal })),
  );
  return { child, port, stderr: () => stderr, exited };
}

function get(port: number, call: HttpCall, agent?: Agent) {
  return new Promise<{ status: number; error: string | null }>((resolve) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        method: call.method,
        path: call.path,
        headers: call.headers,
        agent,
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve({ status: res.statusCode ?? 0, error: null }));
        res.on("error", (error: Error & { code?: string }) =>
          resolve({ status: 0, error: error.code ?? error.message }),
        );
      },
    );
    req.on("error", (error: Error & { code?: string }) =>
      resolve({ status: 0, error: error.code ?? error.message }),
    );
    req.end();
  });
}

async function waitUntilReady(server: ServerProcess, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (server.child.exitCode !== null) return false;
    const result = await get(server.port, { method: "GET", path: "/readyz" });
    if (result.status === 200) return true;
    await sleep(50);
  }
  return false;
}

async function expectBootRefusal(
  name: string,
  env: Record<string, string>,
  pattern: RegExp,
  checks: Checks,
): Promise<string> {
  const server = spawnServer(env, Number(env.PORT));
  const timer = setTimeout(() => server.child.kill("SIGKILL"), 15_000);
  const { code } = await server.exited;
  clearTimeout(timer);
  const stderr = server.stderr().trim();
  const echoed = Object.values(env).some((value) => value.length >= 24 && stderr.includes(value));
  checks.expect(
    `Production boot (real subprocess) refuses ${name} with exit code 1`,
    code === 1 && pattern.test(stderr) && !echoed,
    { code, stderr: stderr.slice(0, 200), echoedSecret: echoed },
  );
  return stderr;
}

async function bootChecks(environment: Environment, checks: Checks) {
  const port = await freePort();
  const base = productionEnv(environment, port);
  const stderr: Record<string, string> = {};
  stderr.superuser = await expectBootRefusal(
    "a superuser DATABASE_URL (REQUIRE_STRICT_DB_ROLE defaults to true)",
    { ...base, DATABASE_URL: environment.database.ownerUrl },
    /REQUIRE_STRICT_DB_ROLE refused startup\. Database role \S+ has rolsuper\./,
    checks,
  );
  stderr.placeholder = await expectBootRefusal(
    "a REPLACE_WITH_* placeholder secret",
    { ...base, SENDER_HMAC_SECRET: "REPLACE_WITH_32_PLUS_BYTE_SECRET_VALUE_HERE" },
    /Reviews startup failed\. Check runtime configuration\./,
    checks,
  );
  stderr.http = await expectBootRefusal(
    "an http://localhost APP_BASE_URL",
    { ...base, APP_BASE_URL: `http://localhost:${port}` },
    /Reviews startup failed\. Check runtime configuration\./,
    checks,
  );
  const { MEDIA_S3_ENDPOINT: _endpoint, ...withoutEndpoint } = base;
  stderr.media = await expectBootRefusal(
    "a partial MEDIA_S3_* configuration",
    withoutEndpoint,
    /Reviews startup failed\. Check runtime configuration\./,
    checks,
  );
  return stderr;
}

interface HeldRequest {
  readonly firstHalfSent: Promise<void>;
  readonly response: Promise<{ status: number; error: string | null }>;
  finish(): void;
}

function holdRequestOpen(port: number, call: HttpCall, agent: Agent): HeldRequest {
  const body = Buffer.from(String(call.body ?? ""), "utf8");
  const half = Math.floor(body.length / 2);
  const req = request({
    host: "127.0.0.1",
    port,
    method: call.method,
    path: call.path,
    agent,
    headers: { ...call.headers, "content-length": String(body.length) },
  });
  const response = new Promise<{ status: number; error: string | null }>((resolve) => {
    req.on("response", (res) => {
      res.resume();
      res.on("end", () => resolve({ status: res.statusCode ?? 0, error: null }));
      res.on("error", (error: Error & { code?: string }) =>
        resolve({ status: 0, error: error.code ?? error.message }),
      );
    });
    req.on("error", (error: Error & { code?: string }) =>
      resolve({ status: 0, error: error.code ?? error.message }),
    );
  });
  const firstHalfSent = new Promise<void>((resolve) => {
    req.on("error", () => resolve());
    req.write(body.subarray(0, half), () => resolve());
  });
  return { firstHalfSent, response, finish: () => req.end(body.subarray(half)) };
}

async function drainCheck(environment: Environment, dataset: Dataset, checks: Checks) {
  const port = await freePort();
  const server = spawnServer(productionEnv(environment, port), port);
  const ready = await waitUntilReady(server, 15_000);
  checks.expect(
    "Production boot (real subprocess) succeeds as reviews_app with a valid production config",
    ready,
    ready ? "readyz 200" : server.stderr().slice(0, 300),
  );
  if (!ready) {
    server.child.kill("SIGKILL");
    return { ready };
  }
  const health = await get(port, { method: "GET", path: "/healthz" });
  const exported = await environment.deps.core.exportProfile(dataset.pilot.id);
  const agent = new Agent({ keepAlive: false, maxSockets: DRAIN_REQUESTS });
  const held = Array.from({ length: DRAIN_REQUESTS }, () =>
    holdRequestOpen(
      port,
      adminCall({
        secret: environment.secrets.adminHmac,
        method: "POST",
        path: "/v1/admin/profile/diff",
        tenantId: dataset.pilot.id,
        body: { proposal: exported.profile },
      }),
      agent,
    ),
  );
  await Promise.all(held.map((entry) => entry.firstHalfSent));
  await sleep(DRAIN_SETTLE_MS);
  const signalledAt = performance.now();
  server.child.kill("SIGTERM");
  await sleep(DRAIN_SETTLE_MS);
  const duringDrain = await get(port, { method: "GET", path: "/healthz" });
  const stillRunning = server.child.exitCode === null;
  for (const entry of held) entry.finish();
  const responses = await Promise.all(held.map((entry) => entry.response));
  const answeredMs = Math.round(performance.now() - signalledAt);
  const exit = await Promise.race([
    server.exited,
    sleep(DRAIN_EXIT_LIMIT_MS + 5_000).then(() => ({ code: null, signal: null })),
  ]);
  const exitMs = Math.round(performance.now() - signalledAt);
  if (exit.code === null) server.child.kill("SIGKILL");
  agent.destroy();
  const ok = responses.filter((entry) => entry.status === 200).length;
  const errors = responses.flatMap((entry) => (entry.error ? [entry.error] : []));
  checks.equal("SIGTERM drain: the server answered /healthz before the signal", health.status, 200);
  checks.expect(
    "SIGTERM drain: the process stays alive while requests are in flight and refuses new connections",
    stillRunning && duringDrain.status === 0,
    { stillRunning, newConnection: duringDrain.error ?? duringDrain.status },
  );
  checks.equal(
    `SIGTERM drain: ${DRAIN_REQUESTS}/${DRAIN_REQUESTS} in-flight requests complete with HTTP 200`,
    { ok, errors },
    { ok: DRAIN_REQUESTS, errors: [] },
  );
  checks.expect(
    `SIGTERM drain: the process exits with code 0 within ${DRAIN_EXIT_LIMIT_MS} ms`,
    exit.code === 0 && exitMs <= DRAIN_EXIT_LIMIT_MS,
    { code: exit.code, signal: exit.signal, exitMs },
  );
  return {
    ready,
    inFlight: DRAIN_REQUESTS,
    ok,
    errors,
    lastResponseAfterSignalMs: answeredMs,
    exitAfterSignalMs: exitMs,
    exitCode: exit.code,
    statuses: [...new Set(responses.map((entry) => entry.status))],
    stderr: server.stderr().trim().slice(0, 300),
    unreadRequests: await unreadRequestProbe(environment, dataset),
  };
}

async function unreadRequestProbe(environment: Environment, dataset: Dataset) {
  const port = await freePort();
  const server = spawnServer(productionEnv(environment, port), port);
  if (!(await waitUntilReady(server, 15_000))) {
    server.child.kill("SIGKILL");
    return { ran: false };
  }
  const agent = new Agent({ keepAlive: false, maxSockets: DRAIN_REQUESTS });
  const sent = Array.from({ length: DRAIN_REQUESTS }, () =>
    get(
      port,
      adminCall({
        secret: environment.secrets.adminHmac,
        method: "GET",
        path: "/v1/admin/profile",
        tenantId: dataset.pilot.id,
      }),
      agent,
    ),
  );
  server.child.kill("SIGTERM");
  const responses = await Promise.all(sent);
  const exit = await Promise.race([
    server.exited,
    sleep(DRAIN_EXIT_LIMIT_MS).then(() => ({ code: null, signal: null })),
  ]);
  if (exit.code === null) server.child.kill("SIGKILL");
  agent.destroy();
  return {
    ran: true,
    sentWithSignal: DRAIN_REQUESTS,
    answered200: responses.filter((entry) => entry.status === 200).length,
    reset: responses.filter((entry) => entry.error !== null).length,
    exitCode: exit.code,
  };
}

function pnpmAudit(args: readonly string[]) {
  return new Promise<{
    ran: boolean;
    vulnerabilities: Record<string, number>;
    dependencies: number;
    detail: string;
  }>((resolve) => {
    execFile(
      "pnpm",
      ["audit", ...args, "--json"],
      { cwd: REPO_ROOT, timeout: 120_000, maxBuffer: 32 * 1024 * 1024 },
      (_error, stdout) => {
        try {
          const parsed = JSON.parse(stdout) as {
            metadata?: { vulnerabilities?: Record<string, number>; totalDependencies?: number };
          };
          const vulnerabilities = parsed.metadata?.vulnerabilities;
          if (!vulnerabilities) throw new Error("no metadata");
          resolve({
            ran: true,
            vulnerabilities,
            dependencies: parsed.metadata?.totalDependencies ?? 0,
            detail: "",
          });
        } catch {
          resolve({
            ran: false,
            vulnerabilities: {},
            dependencies: 0,
            detail: stdout.slice(0, 200),
          });
        }
      },
    );
  });
}

async function auditChecks(checks: Checks) {
  const results: Record<string, Awaited<ReturnType<typeof pnpmAudit>>> = {};
  for (const [name, args] of [
    ["pnpm audit --prod", ["--prod"]],
    ["pnpm audit", []],
  ] as const) {
    const result = await pnpmAudit(args);
    results[name] = result;
    checks.expect(
      `Supply chain: ${name} ran and returned counts`,
      result.ran,
      result.ran ? result.vulnerabilities : result.detail,
    );
    checks.equal(
      `Supply chain: ${name} reports 0 critical and 0 high`,
      { critical: result.vulnerabilities.critical, high: result.vulnerabilities.high },
      { critical: 0, high: 0 },
    );
  }
  return results;
}

export async function runProductionSuite(
  environment: Environment,
  dataset: Dataset,
): Promise<SuiteResult> {
  const started = performance.now();
  const checks = new Checks();
  const metrics: Record<string, unknown> = {};
  const run = async (name: string, work: () => Promise<unknown> | unknown) => {
    try {
      metrics[name] = await work();
    } catch (error) {
      checks.expect(
        `${name}: ran to completion`,
        false,
        error instanceof Error ? error.message : error,
      );
    }
  };
  await run("configRefusals", () => configRefusals(environment, checks));
  await run("bootRefusals", () => bootChecks(environment, checks));
  await run("sigtermDrain", () => drainCheck(environment, dataset, checks));
  await run("audit", () => auditChecks(checks));
  return {
    id: "production",
    title: "Suite 4: production fail-closed boot, graceful SIGTERM drain and supply-chain audit",
    checks: checks.list,
    durationMs: Math.round(performance.now() - started),
    metrics,
  };
}
