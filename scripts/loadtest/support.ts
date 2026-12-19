import { createHmac, sign, type KeyObject } from "node:crypto";
import { Agent, request, type IncomingHttpHeaders } from "node:http";
import { signCheckoutBlockPayload } from "../../src/domain/checkout-cro.ts";
import { signAdminS2SRequest } from "../../src/domain/s2s-auth.ts";
import { signShopifySessionToken } from "../../src/domain/shopify-session-token.ts";

export type Mode = "full" | "quick";
export const SUITE_IDS = ["soak", "isolation", "blackbox", "production"] as const;
export type SuiteId = (typeof SUITE_IDS)[number];

export interface CliOptions {
  readonly mode: Mode;
  readonly databaseUrl: string;
  readonly jsonOut: string | null;
  readonly suites: readonly SuiteId[];
  readonly soakSeconds: number | null;
  /** HTTP worker processes that serve the load. 1 serves from the harness process. */
  readonly workers: number;
  /** Virtual clients of the soak, spread over its load threads. */
  readonly clients: number;
}

export const DEFAULT_SOAK_CLIENTS = 32;
export const SOAK_LOAD_THREADS = 4;
const MAX_HTTP_WORKERS = 32;
const MAX_SOAK_CLIENTS = 256;

const SUITE_ALIASES: ReadonlyMap<string, SuiteId> = new Map(
  SUITE_IDS.flatMap((suite, index) => [
    [String(index + 1), suite],
    [suite, suite],
  ]),
);

export class UsageError extends Error {
  override readonly name = "UsageError";
}

export function parseCliOptions(argv: readonly string[], env: NodeJS.ProcessEnv): CliOptions {
  const flags = new Map<string, string>();
  for (const arg of argv) {
    const match = /^--([a-z-]+)=(.*)$/s.exec(arg);
    if (!match?.[1] || match[2] === undefined) throw new UsageError(`Unknown argument ${arg}`);
    flags.set(match[1], match[2]);
  }
  const known = new Set([
    "mode",
    "database-url",
    "json-out",
    "suites",
    "soak-seconds",
    "workers",
    "clients",
  ]);
  for (const name of flags.keys()) {
    if (!known.has(name)) throw new UsageError(`Unknown flag --${name}`);
  }
  const mode = flags.get("mode") ?? "full";
  if (mode !== "full" && mode !== "quick") throw new UsageError("--mode must be full or quick");
  const databaseUrl = flags.get("database-url") ?? env.LOADTEST_DATABASE_URL ?? "";
  const parsedUrl = URL.parse(databaseUrl);
  if (!parsedUrl || !["postgres:", "postgresql:"].includes(parsedUrl.protocol)) {
    throw new UsageError("--database-url must be a postgres:// superuser bootstrap URL");
  }
  const suiteNames = (flags.get("suites") ?? "1,2,3,4")
    .split(",")
    .map((raw) => raw.trim())
    .filter((name) => name !== "");
  if (suiteNames.length === 0) throw new UsageError("--suites must name at least one suite");
  const suites = suiteNames.map((name) => {
    const suite = SUITE_ALIASES.get(name);
    if (!suite) throw new UsageError(`Unknown suite ${name}`);
    return suite;
  });
  const soakRaw = flags.get("soak-seconds");
  if (soakRaw !== undefined && !/^[1-9]\d{0,3}$/.test(soakRaw)) {
    throw new UsageError("--soak-seconds must be an integer from 1 to 9999");
  }
  const workersRaw = flags.get("workers") ?? "1";
  if (!/^[1-9]\d?$/.test(workersRaw) || Number(workersRaw) > MAX_HTTP_WORKERS) {
    throw new UsageError(`--workers must be an integer from 1 to ${MAX_HTTP_WORKERS}`);
  }
  const clientsRaw = flags.get("clients") ?? String(DEFAULT_SOAK_CLIENTS);
  const clients = Number(clientsRaw);
  if (
    !/^[1-9]\d{0,2}$/.test(clientsRaw) ||
    clients > MAX_SOAK_CLIENTS ||
    clients % SOAK_LOAD_THREADS !== 0
  ) {
    throw new UsageError(
      `--clients must be a multiple of ${SOAK_LOAD_THREADS} from ${SOAK_LOAD_THREADS} to ${MAX_SOAK_CLIENTS}`,
    );
  }
  return {
    mode,
    databaseUrl,
    jsonOut: flags.get("json-out") || null,
    suites: SUITE_IDS.filter((suite) => suites.includes(suite)),
    soakSeconds: soakRaw === undefined ? null : Number(soakRaw),
    workers: Number(workersRaw),
    clients,
  };
}

export interface Check {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
}

function describeValue(value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text === undefined ? String(value) : text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

export class Checks {
  readonly list: Check[] = [];

  expect(name: string, ok: boolean, detail: unknown = ""): boolean {
    this.list.push({ name, ok, detail: describeValue(detail) });
    return ok;
  }

  equal(name: string, actual: unknown, expected: unknown): boolean {
    const ok = JSON.stringify(actual) === JSON.stringify(expected);
    return this.expect(
      name,
      ok,
      ok
        ? describeValue(actual)
        : `got ${describeValue(actual)}, expected ${describeValue(expected)}`,
    );
  }

  oneOf(name: string, actual: unknown, allowed: readonly unknown[]): boolean {
    const ok = allowed.includes(actual);
    return this.expect(
      name,
      ok,
      ok
        ? describeValue(actual)
        : `got ${describeValue(actual)}, allowed ${describeValue(allowed)}`,
    );
  }

  get failed(): readonly Check[] {
    return this.list.filter((check) => !check.ok);
  }
}

export interface LatencySummary {
  readonly count: number;
  readonly p50: number;
  readonly p95: number;
  readonly p99: number;
  readonly max: number;
  readonly mean: number;
}

const round2 = (value: number) => Math.round(value * 100) / 100;

export function summarizeLatency(samples: readonly number[]): LatencySummary {
  if (samples.length === 0) return { count: 0, p50: 0, p95: 0, p99: 0, max: 0, mean: 0 };
  const sorted = Float64Array.from(samples).toSorted();
  const at = (quantile: number) =>
    sorted[Math.min(sorted.length - 1, Math.ceil(quantile * sorted.length) - 1)] ?? 0;
  let total = 0;
  for (const sample of sorted) total += sample;
  return {
    count: sorted.length,
    p50: round2(at(0.5)),
    p95: round2(at(0.95)),
    p99: round2(at(0.99)),
    max: round2(sorted[sorted.length - 1] ?? 0),
    mean: round2(total / sorted.length),
  };
}

export interface HttpResult {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly body: Buffer;
  readonly ms: number;
  readonly error: string | null;
}

export interface HttpCall {
  readonly method: string;
  readonly path: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | Uint8Array;
  readonly chunks?: Iterable<Uint8Array>;
}

export interface HttpClient {
  send(call: HttpCall): Promise<HttpResult>;
  close(): void;
}

export function createHttpClient(port: number, maxSockets: number): HttpClient {
  const agent = new Agent({ keepAlive: true, maxSockets });
  return {
    send(call) {
      const started = performance.now();
      return new Promise<HttpResult>((resolve) => {
        const fail = (error: Error & { code?: string }) =>
          resolve({
            status: 0,
            headers: {},
            body: Buffer.alloc(0),
            ms: performance.now() - started,
            error: error.code ?? error.message,
          });
        const body =
          call.body === undefined
            ? undefined
            : typeof call.body === "string"
              ? Buffer.from(call.body, "utf8")
              : call.body;
        const req = request(
          {
            agent,
            host: "127.0.0.1",
            port,
            method: call.method,
            path: call.path,
            headers: {
              ...call.headers,
              ...(body ? { "content-length": String(body.byteLength) } : {}),
            },
          },
          (res) => {
            const parts: Buffer[] = [];
            res.on("data", (chunk: Buffer) => parts.push(chunk));
            res.on("error", fail);
            res.on("end", () =>
              resolve({
                status: res.statusCode ?? 0,
                headers: res.headers,
                body: Buffer.concat(parts),
                ms: performance.now() - started,
                error: null,
              }),
            );
          },
        );
        req.on("error", fail);
        if (call.chunks) {
          for (const chunk of call.chunks) req.write(chunk);
          req.end();
        } else {
          req.end(body);
        }
      });
    },
    close() {
      agent.destroy();
    },
  };
}

export function parseJson(result: HttpResult): unknown {
  try {
    return JSON.parse(result.body.toString("utf8"));
  } catch {
    return null;
  }
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function field(value: unknown, ...path: readonly string[]): unknown {
  let current = value;
  for (const key of path) {
    if (!isObject(current)) return undefined;
    current = current[key];
  }
  return current;
}

export const nowSeconds = () => Math.floor(Date.now() / 1000);

export type AdminRole = "lead" | "moderator";

export interface AdminCallInput {
  readonly secret: string;
  readonly method: string;
  readonly path: string;
  readonly tenantId: string;
  readonly role?: AdminRole;
  readonly body?: unknown;
  readonly timestamp?: number;
  readonly headers?: Readonly<Record<string, string>>;
}

export function adminCall(input: AdminCallInput): HttpCall {
  const role = input.role ?? "lead";
  const raw = input.body === undefined ? "" : JSON.stringify(input.body);
  const timestamp = input.timestamp ?? nowSeconds();
  const actorId = `loadtest-${role}`;
  const signature = signAdminS2SRequest({
    secret: input.secret,
    timestamp,
    method: input.method,
    pathnameAndQuery: input.path,
    rawBody: raw,
    tenantId: input.tenantId,
    actorId,
    actorKind: "person",
    role,
  });
  return {
    method: input.method,
    path: input.path,
    headers: {
      "content-type": "application/json",
      "x-archway-timestamp": String(timestamp),
      "x-archway-tenant": input.tenantId,
      "x-archway-actor": actorId,
      "x-archway-actor-kind": "person",
      "x-archway-role": role,
      "x-archway-admin-signature": signature,
      ...input.headers,
    },
    ...(raw ? { body: raw } : {}),
  };
}

export interface CartRequest {
  readonly slot: string;
  readonly cartToken: string;
  readonly productId: string;
}

export function shopifyRenderCall(input: {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly shopDomain: string;
  readonly cart: CartRequest;
  readonly forwardedFor?: string;
}): HttpCall {
  const now = nowSeconds();
  const token = signShopifySessionToken(
    { aud: input.clientId, dest: input.shopDomain, exp: now + 120, iat: now },
    input.clientSecret,
  );
  return {
    method: "POST",
    path: "/v1/checkout-blocks/shopify-render",
    headers: {
      origin: "https://extensions.shopifycdn.com",
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      ...(input.forwardedFor ? { "x-forwarded-for": input.forwardedFor } : {}),
    },
    body: JSON.stringify({
      slot: input.cart.slot,
      cartToken: input.cart.cartToken,
      cartLines: [{ productId: input.cart.productId, quantity: 1 }],
      subtotal: 4999,
      currencyCode: "USD",
    }),
  };
}

export function commerceRenderCall(input: {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly orgId: string;
  readonly cart: CartRequest;
}): HttpCall {
  const timestamp = String(nowSeconds());
  const body = JSON.stringify({
    slot: input.cart.slot,
    cartToken: input.cart.cartToken,
    orgId: input.orgId,
    clientId: input.clientId,
    cartLines: [{ productId: input.cart.productId, quantity: 1 }],
    subtotal: "49.99",
    currencyCode: "USD",
    countryCode: "US",
  });
  return {
    method: "POST",
    path: "/v1/checkout-blocks/commerce-render",
    headers: {
      "content-type": "application/json",
      "x-archway-client-id": input.clientId,
      "x-archway-org-id": input.orgId,
      "x-archway-timestamp": timestamp,
      "x-archway-signature": signCheckoutBlockPayload(body, input.clientSecret, timestamp),
    },
    body,
  };
}

export function shopifyWebhookCall(input: {
  readonly secret: string;
  readonly topic: string;
  readonly shopDomain: string;
  readonly body: unknown;
  readonly webhookId: string;
}): HttpCall {
  const body = typeof input.body === "string" ? input.body : JSON.stringify(input.body);
  return {
    method: "POST",
    path: "/v1/webhooks/shopify",
    headers: {
      "content-type": "application/json",
      "x-shopify-hmac-sha256": createHmac("sha256", input.secret).update(body).digest("base64"),
      "x-shopify-topic": input.topic,
      "x-shopify-shop-domain": input.shopDomain,
      "x-shopify-api-version": "2026-10",
      "x-shopify-webhook-id": input.webhookId,
      "x-shopify-event-id": input.webhookId,
      "x-shopify-triggered-at": new Date().toISOString().replace("Z", "000000Z"),
    },
    body,
  };
}

const base64UrlJson = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

export function signBearerJwt(
  privateKey: KeyObject,
  kid: string,
  claims: Readonly<Record<string, unknown>>,
): string {
  const data = `${base64UrlJson({ alg: "RS256", kid })}.${base64UrlJson(claims)}`;
  return `Bearer ${data}.${sign("sha256", Buffer.from(data), privateKey).toString("base64url")}`;
}

export function required<T>(value: T | undefined | null, what: string): T {
  if (value === undefined || value === null) throw new Error(`Missing ${what}`);
  return value;
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function runConcurrently<T>(
  count: number,
  work: (index: number) => Promise<T>,
): Promise<T[]> {
  return Promise.all(Array.from({ length: count }, (_, index) => work(index)));
}

export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

export function csvCell(value: string): string {
  return /[",\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

export interface SuiteResult {
  readonly id: SuiteId;
  readonly title: string;
  readonly checks: readonly Check[];
  readonly durationMs: number;
  readonly metrics: Readonly<Record<string, unknown>>;
}
