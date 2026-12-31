import { availableParallelism, loadavg } from "node:os";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import type { Db } from "../../src/store/db.ts";
import { findTopPublishedQuote, readCheckoutCroBundle } from "../../src/store/checkout-cro.ts";
import { productPageBundle } from "../../src/store/public.ts";
import { integrityGroupStats, queueRows } from "../../src/store/reads.ts";
import type { Environment } from "./bootstrap.ts";
import { summarizePlan, type PlanSummary } from "./explain.ts";
import { CHECKOUT_SLOT, type Dataset, type SeededTenant } from "./seed.ts";
import type { SoakWorkerInput, SoakWorkerOutput } from "./soak-worker.ts";
import {
  adminCall,
  Checks,
  commerceRenderCall,
  createHttpClient,
  csvCell,
  field,
  parseJson,
  runConcurrently,
  shopifyRenderCall,
  sleep,
  SOAK_LOAD_THREADS,
  summarizeLatency,
  type HttpCall,
  type HttpClient,
  type LatencySummary,
  type Mode,
  type SuiteResult,
} from "./support.ts";

const GUARDED_RELATIONS = ["review", "review_revision", "decision"];
const HOT_PATH_RELATIONS = ["review", "review_revision"];
const INTEGRITY_WINDOW_MS = 30 * 86_400_000;
const BASELINE_CLIENTS = 4;
const CRO_P99_TARGET_MS = 50;
const CRO_P99_HARD_GATE_MS = 150;
const PDP_IMPORT_P99_LIMIT_MS = 800;
const LOAD_THREADS = SOAK_LOAD_THREADS;
const WORKER_TICK_MS = 2_000;
const PUBLIC_READ_LIMIT = 600;
const WINDOW_MS = 60_000;
const TICK_GAP_ALLOWANCE = 1.5;
const RSS_GROWTH_LIMIT = 1.35;

interface SoakShape {
  readonly soakSeconds: number;
  readonly baselineSeconds: number;
  readonly csvRows: number;
  readonly xmlRows: number;
  readonly warmCartsPerTenant: number;
  readonly memorySampleMs: number;
}

const SOAK_SHAPES: Readonly<Record<Mode, SoakShape>> = {
  full: {
    soakSeconds: 180,
    baselineSeconds: 20,
    csvRows: 10_000,
    xmlRows: 2_500,
    warmCartsPerTenant: 300,
    memorySampleMs: 15_000,
  },
  quick: {
    soakSeconds: 10,
    baselineSeconds: 3,
    csvRows: 1_000,
    xmlRows: 250,
    warmCartsPerTenant: 40,
    memorySampleMs: 1_000,
  },
};

const EXPLAIN_EXECUTIONS = 10;

interface ExplainedQuery extends PlanSummary {
  readonly name: string;
  readonly coldExecutionMs: number;
  /** Every execution on the one session, in order, so a plan-cache regression shows. */
  readonly executionsMs: readonly number[];
}

/**
 * Sequential scans the transaction has started on each guarded relation. EXPLAIN does not show
 * the statements a function runs, and this counts them too.
 */
async function guardedSeqScans(client: Pick<Db, "query">): Promise<Map<string, number>> {
  const { rows } = await client.query<{ relname: string; scans: string }>(
    `select relname, seq_scan::text as scans from pg_stat_xact_all_tables
     where schemaname = 'public' and relname = any($1::text[])`,
    [GUARDED_RELATIONS],
  );
  return new Map(rows.map((row) => [row.relname, Number(row.scans)]));
}

async function explainAsAppRole(
  environment: Environment,
  tenantId: string,
  name: string,
  run: (db: Pick<Db, "query">) => Promise<unknown>,
): Promise<ExplainedQuery> {
  const client = await environment.database.owner.connect();
  try {
    await client.query("begin");
    await client.query("set local role reviews_app");
    await client.query("select set_config('app.workspace_id', $1, true)", [tenantId]);
    const plans: PlanSummary[] = [];
    const explaining = {
      async query(text: string, values?: unknown[]) {
        const { rows } = await client.query<{ "QUERY PLAN": unknown }>(
          `explain (analyze, buffers, format json) ${text}`,
          values,
        );
        plans.push(summarizePlan(rows[0]?.["QUERY PLAN"], GUARDED_RELATIONS));
        return client.query(text, values);
      },
    } as unknown as Pick<Db, "query">;
    const scansBefore = await guardedSeqScans(client);
    for (let attempt = 0; attempt < EXPLAIN_EXECUTIONS; attempt++) await run(explaining);
    const scansAfter = await guardedSeqScans(client);
    await client.query("rollback");
    const { rows } = await client.query<{ clear: boolean }>(`
      select nullif(current_setting('app.workspace_id', true), '') is null
         and nullif(current_setting('app.tenant_id', true), '') is null as clear
    `);
    if (!rows[0]?.clear) throw new Error(`Tenant scope leaked after EXPLAIN for ${name}`);
    const cold = plans[0];
    const warm = plans.at(-1);
    if (!cold || !warm) throw new Error(`No plan captured for ${name}`);
    const scannedInside = [...scansAfter]
      .filter(([relation, scans]) => scans > (scansBefore.get(relation) ?? 0))
      .map(([relation]) => relation);
    const withInside = (relations: readonly string[]) =>
      [...new Set([...relations, ...scannedInside])].toSorted();
    return {
      name,
      ...warm,
      seqScans: withInside(warm.seqScans),
      executedSeqScans: withInside(warm.executedSeqScans),
      coldExecutionMs: cold.executionMs,
      executionsMs: plans.map((plan) => plan.executionMs),
    };
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function explainHotPaths(environment: Environment, dataset: Dataset, checks: Checks) {
  const { pilot } = dataset;
  const hotProduct = pilot.hot[0] ?? "";
  const fourStarProduct = pilot.fourStar[0] ?? "";
  const warmCart = "lt-explain-warm-cart";
  await environment.deps.cro.renderBlocks(pilot.id, {
    slot: CHECKOUT_SLOT,
    cartToken: warmCart,
    cartLines: [{ productId: fourStarProduct, quantity: 1 }],
    subtotal: 4999,
    currencyCode: "USD",
  });
  const fiveStars = await environment.database.owner.query<{ n: number }>(
    `select count(*)::int as n from review
     where tenant_id = $1 and product_id = $2 and state = 'published' and published_rating = 5`,
    [pilot.id, fourStarProduct],
  );
  checks.equal(
    `EXPLAIN fixture: 4-star-only product ${fourStarProduct} has zero 5-star reviews`,
    fiveStars.rows[0]?.n,
    0,
  );
  const quote = (minRating: 4 | 5) => (db: Pick<Db, "query">) =>
    findTopPublishedQuote(db, {
      tenantId: pilot.id,
      cartProductIds: [fourStarProduct],
      matchMode: "cart_product_first",
      verifiedOnly: true,
      minRating,
    });
  const queries = [
    await explainAsAppRole(environment, pilot.id, "productPageBundle (hot PDP)", (db) =>
      productPageBundle(db, pilot.id, hotProduct, { limit: 11 }),
    ),
    await explainAsAppRole(
      environment,
      pilot.id,
      "findTopPublishedQuote (4-star-only product, minRating 5)",
      quote(5),
    ),
    await explainAsAppRole(
      environment,
      pilot.id,
      "findTopPublishedQuote (4-star-only product, minRating 4)",
      quote(4),
    ),
    await explainAsAppRole(environment, pilot.id, "moderationQueue (pending + flags)", (db) =>
      queueRows(db, pilot.id),
    ),
    await explainAsAppRole(environment, pilot.id, "readCheckoutCroBundle (warm cart)", (db) =>
      readCheckoutCroBundle(db, pilot.id, warmCart, [fourStarProduct]),
    ),
  ];
  for (const query of queries) {
    checks.equal(
      `EXPLAIN ${query.name}: no Seq Scan on review or review_revision`,
      query.seqScans.filter((relation) => HOT_PATH_RELATIONS.includes(relation)),
      [],
    );
  }
  const now = Date.now();
  const integrity = await explainAsAppRole(
    environment,
    pilot.id,
    "integrityReport (30-day window)",
    (db) =>
      integrityGroupStats(db, pilot.id, {
        from: new Date(now - INTEGRITY_WINDOW_MS),
        to: new Date(now),
      }),
  );
  checks.equal(
    `EXPLAIN ${integrity.name}: no executed Seq Scan on review, review_revision or decision`,
    integrity.executedSeqScans,
    [],
  );
  checks.expect(
    `EXPLAIN ${integrity.name}: reads revisions through review_revision_tenant_submitted`,
    integrity.indexesUsed.includes("review_revision_tenant_submitted"),
    integrity.indexesUsed,
  );
  return [...queries, integrity];
}

function onsiteReview(tenant: SeededTenant, forwardedFor: string, extra: object = {}): HttpCall {
  return {
    method: "POST",
    path: `/v1/${tenant.publicKey}/reviews`,
    headers: { "content-type": "application/json", "x-forwarded-for": forwardedFor },
    body: JSON.stringify({
      productId: tenant.regular[0],
      rating: 4,
      body: `Burst probe review from ${forwardedFor} at ${performance.now()}: solid and well made.`,
      ...extra,
    }),
  };
}

function question(tenant: SeededTenant, forwardedFor: string): HttpCall {
  return {
    method: "POST",
    path: `/v1/public/${tenant.publicKey}/products/${tenant.regular[0]}/questions`,
    headers: { "content-type": "application/json", "x-forwarded-for": forwardedFor },
    body: JSON.stringify({
      body: `Burst probe question ${performance.now()}: is it machine washable?`,
    }),
  };
}

async function perIpBurstProbe(http: HttpClient, dataset: Dataset, checks: Checks) {
  const tenant = dataset.tenants.find((entry) => entry.plan === "growth") ?? dataset.partner;
  const abusive = "203.0.113.50";
  const statuses: number[] = [];
  for (let i = 0; i < 14; i++)
    statuses.push((await http.send(onsiteReview(tenant, abusive))).status);
  checks.equal("Per-IP burst: one IP gets ten 201 then 429 on public review posts", statuses, [
    ...Array.from({ length: 10 }, () => 201),
    429,
    429,
    429,
    429,
  ]);
  const neighbours = await runConcurrently(
    5,
    async (i) => (await http.send(onsiteReview(tenant, `203.0.113.${60 + i}`))).status,
  );
  checks.equal(
    "Per-IP burst: five other IPs still get 201 while the abusive IP is limited",
    neighbours,
    [201, 201, 201, 201, 201],
  );
  const spoofed = await runConcurrently(
    3,
    async (i) => (await http.send(onsiteReview(tenant, `198.51.100.${i + 1}, ${abusive}`))).status,
  );
  checks.equal(
    "TRUST_PROXY_HOPS=1: a rotated left-most X-Forwarded-For entry does not escape the limit",
    spoofed,
    [429, 429, 429],
  );
  const honeypot = await http.send(
    onsiteReview(tenant, "203.0.113.70", { website: "https://spam.example" }),
  );
  checks.equal("Per-IP burst: honeypot post from a fresh IP answers 202", honeypot.status, 202);
  const questionStatuses: number[] = [];
  for (let i = 0; i < 12; i++)
    questionStatuses.push((await http.send(question(tenant, abusive))).status);
  checks.equal("Per-IP burst: one IP gets ten 201 then 429 on public questions", questionStatuses, [
    ...Array.from({ length: 10 }, () => 201),
    429,
    429,
  ]);
  const otherQuestion = await http.send(question(tenant, "203.0.113.80"));
  checks.equal("Per-IP burst: another IP still posts a question (201)", otherQuestion.status, 201);
  return { tenant: tenant.label, reviewStatuses: statuses, neighbours, spoofed, questionStatuses };
}

function okendoCsv(rows: number): string {
  const header =
    "reviewid,productid,title,body,rating,datecreated,name,email,status,isverifiedbuyer";
  const lines = Array.from({ length: rows }, (_, i) =>
    [
      `lt-okd-${i}`,
      `imp-csv-${String(i % 50).padStart(3, "0")}`,
      `Imported headline ${i}`,
      `Imported Okendo review ${i}: bought as a gift, arrived quickly, would order again.`,
      String(1 + ((i * 7) % 5)),
      new Date(Date.UTC(2026, 0, 1) + i * 3_600_000).toISOString(),
      `Importer ${i}`,
      `importer-${i}@example.com`,
      "approved",
      "true",
    ]
      .map(csvCell)
      .join(","),
  );
  return [header, ...lines].join("\n");
}

function powerReviewsXml(rows: number): string {
  const reviews = Array.from({ length: rows }, (_, i) =>
    [
      "<review>",
      `<review_id>lt-prx-${i}</review_id>`,
      `<page_id>imp-xml-${String(i % 25).padStart(3, "0")}</page_id>`,
      `<rating>${1 + ((i * 3) % 5)}</rating>`,
      `<headline>Imported XML headline ${i}</headline>`,
      `<comments>Imported PowerReviews row ${i}: comfortable, true to size, good value.</comments>`,
      `<nickname>XML Importer ${i}</nickname>`,
      `<email>xml-importer-${i}@example.com</email>`,
      `<created_date>${new Date(Date.UTC(2026, 2, 1) + i * 3_600_000).toISOString()}</created_date>`,
      "<is_verified_buyer>true</is_verified_buyer>",
      "<status>approved</status>",
      "</review>",
    ].join(""),
  );
  return `<?xml version="1.0" encoding="UTF-8"?>\n<export>\n<reviews>${reviews.join("\n")}</reviews>\n</export>`;
}

interface ImportOutcome {
  readonly format: string;
  readonly rows: number;
  readonly status: number;
  readonly created: number;
  readonly publishedOnImport: number;
  readonly seconds: number;
  readonly rowsPerSecond: number;
  readonly startedAtMs: number;
  readonly finishedAtMs: number;
}

async function runImport(
  http: HttpClient,
  environment: Environment,
  tenant: SeededTenant,
  format: string,
  rows: number,
  payload: string,
  soakStart: number,
): Promise<ImportOutcome> {
  const startedAtMs = Date.now() - soakStart;
  const result = await http.send(
    adminCall({
      secret: environment.secrets.adminHmac,
      method: "POST",
      path: "/v1/admin/imports",
      tenantId: tenant.id,
      body: { format, payload },
    }),
  );
  const finishedAtMs = Date.now() - soakStart;
  const body = parseJson(result);
  const created = Number(field(body, "counts", "created") ?? 0);
  const seconds = (finishedAtMs - startedAtMs) / 1000;
  return {
    format,
    rows,
    status: result.status,
    created,
    publishedOnImport: Number(field(body, "counts", "publishedOnImport") ?? 0),
    seconds: Math.round(seconds * 100) / 100,
    rowsPerSecond: seconds > 0 ? Math.round(created / seconds) : 0,
    startedAtMs,
    finishedAtMs,
  };
}

async function prewarmCarts(
  http: HttpClient,
  environment: Environment,
  dataset: Dataset,
  perTenant: number,
): Promise<Record<string, string[]>> {
  const carts: Record<string, string[]> = {};
  const { secrets } = environment;
  for (const tenant of dataset.tenants.filter((entry) => entry.plan !== "starter")) {
    const tokens = Array.from({ length: perTenant }, (_, i) => `lt-warm-${tenant.index}-${i}`);
    const statuses = await runConcurrently(8, async (lane) => {
      const seen: number[] = [];
      for (let i = lane; i < tokens.length; i += 8) {
        const cart = {
          slot: CHECKOUT_SLOT,
          cartToken: tokens[i] ?? "",
          productId: tenant.hot[0] ?? "p-0001",
        };
        const call =
          tenant.host === "shopify"
            ? shopifyRenderCall({
                clientId: secrets.shopifyClientId,
                clientSecret: secrets.shopifyClientSecret,
                shopDomain: tenant.shopKey,
                cart,
              })
            : commerceRenderCall({
                clientId: secrets.commerceClientId,
                clientSecret: secrets.commerceClientSecret,
                orgId: tenant.shopKey,
                cart,
              });
        seen.push((await http.send(call)).status);
      }
      return seen;
    });
    const bad = statuses.flat().filter((status) => status !== 200 && status !== 204);
    if (bad.length > 0) {
      throw new Error(`Cart prewarm for ${tenant.label} answered ${[...new Set(bad)].join(",")}`);
    }
    carts[tenant.id] = tokens;
  }
  return carts;
}

interface MemorySample {
  readonly atSec: number;
  readonly rssMb: number;
  readonly heapUsedMb: number;
  readonly externalMb: number;
}

const toMb = (bytes: number) => Math.round((bytes / 1024 / 1024) * 10) / 10;

function mean(values: readonly number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

interface MergedTraffic {
  readonly byGroup: Map<string, { ms: number[]; at: number[]; statuses: Map<number, number> }>;
  readonly networkErrors: Record<string, number>;
  readonly unexpected: SoakWorkerOutput["unexpected"][number][];
  readonly total: number;
}

function mergeTraffic(outputs: readonly SoakWorkerOutput[]): MergedTraffic {
  const byGroup: MergedTraffic["byGroup"] = new Map();
  const networkErrors: Record<string, number> = {};
  const unexpected: SoakWorkerOutput["unexpected"][number][] = [];
  let total = 0;
  for (const output of outputs) {
    for (let i = 0; i < output.count; i++) {
      const name = output.groups[output.group[i] ?? 0] ?? "unknown";
      let entry = byGroup.get(name);
      if (!entry) {
        entry = { ms: [], at: [], statuses: new Map() };
        byGroup.set(name, entry);
      }
      const status = output.status[i] ?? 0;
      entry.ms.push(output.ms[i] ?? 0);
      entry.at.push(output.at[i] ?? 0);
      entry.statuses.set(status, (entry.statuses.get(status) ?? 0) + 1);
    }
    total += output.count;
    for (const [code, count] of Object.entries(output.networkErrors)) {
      networkErrors[code] = (networkErrors[code] ?? 0) + count;
    }
    unexpected.push(...output.unexpected);
  }
  return { byGroup, networkErrors, unexpected, total };
}

function classSamples(
  traffic: MergedTraffic,
  prefix: string,
  window?: { readonly from: number; readonly to: number; readonly inside: boolean },
): number[] {
  const samples: number[] = [];
  for (const [name, entry] of traffic.byGroup) {
    if (!name.startsWith(prefix)) continue;
    for (let i = 0; i < entry.ms.length; i++) {
      const at = entry.at[i] ?? 0;
      if (window && (at >= window.from && at <= window.to) !== window.inside) continue;
      samples.push(entry.ms[i] ?? 0);
    }
  }
  return samples;
}

function statusBreakdown(traffic: MergedTraffic) {
  const totals = new Map<number, number>();
  for (const entry of traffic.byGroup.values()) {
    for (const [status, count] of entry.statuses)
      totals.set(status, (totals.get(status) ?? 0) + count);
  }
  const sum = (from: number, to: number) =>
    [...totals].reduce(
      (acc, [status, count]) => (status >= from && status <= to ? acc + count : acc),
      0,
    );
  return {
    "2xx": sum(200, 299),
    "3xx": sum(300, 399),
    "4xx": sum(400, 499),
    "5xx": sum(500, 599),
    networkErrors: totals.get(0) ?? 0,
    byStatus: Object.fromEntries(
      [...totals].toSorted(([a], [b]) => a - b).map(([status, count]) => [String(status), count]),
    ),
  };
}

function spawnLoadThread(input: SoakWorkerInput, cancel?: AbortSignal): Promise<SoakWorkerOutput> {
  return new Promise((resolve, reject) => {
    const thread = new Worker(new URL("./soak-worker.ts", import.meta.url), { workerData: input });
    const terminate = () => void thread.terminate();
    cancel?.addEventListener("abort", terminate, { once: true });
    if (cancel?.aborted) terminate();
    let output: SoakWorkerOutput | undefined;
    thread.once("message", (message: SoakWorkerOutput) => {
      output = message;
    });
    thread.once("error", reject);
    thread.once("exit", (code) => {
      cancel?.removeEventListener("abort", terminate);
      if (output) resolve(output);
      else reject(new Error(`Load thread ${input.workerIndex} exited with code ${code}`));
    });
  });
}

const publicRead = (path: string, forwardedFor: string): HttpCall => ({
  method: "GET",
  path,
  headers: { "x-forwarded-for": forwardedFor, connection: "close" },
});

const READ_PROBE_ATTEMPTS = 3;
const clockMinute = () => Math.floor(Date.now() / WINDOW_MS);

/**
 * One address reads past the public read limit across every kind of public read route. Each
 * request opens its own connection, so with more than one HTTP worker the requests spread over
 * the workers and the limit must hold for all of them together. The counts are exact only when
 * the whole burst falls in one clock minute. A burst that crosses a minute boundary is run again
 * from a fresh address, so a slow host does not fail the check.
 */
async function publicReadLimitProbe(
  http: HttpClient,
  environment: Environment,
  dataset: Dataset,
  checks: Checks,
) {
  const tenant = dataset.pilot;
  const product = tenant.hot[0];
  const extra = 40;
  const routes: { readonly path: string; readonly served: readonly number[] }[] = [
    { path: `/v1/${tenant.publicKey}/products/${product}/reviews?limit=10`, served: [200] },
    { path: `/v1/${tenant.publicKey}/reviews/${tenant.sampleReviewId}`, served: [200] },
    { path: `/v1/${tenant.publicKey}/media/00000000-0000-4000-8000-000000000000`, served: [404] },
    { path: `/v1/public/${tenant.publicKey}/products/${product}/qa`, served: [200] },
    { path: `/v1/public/${tenant.publicKey}/products/${product}/attributes`, served: [200] },
    { path: `/v1/public/${tenant.publicKey}/products/${product}/summary-ai`, served: [200, 404] },
    { path: `/v1/public/${tenant.publicKey}/products/${product}/group-rollup`, served: [200] },
    { path: `/v1/public/${tenant.publicKey}/products/${product}/group-reviews`, served: [200] },
    { path: `/v1/pk_unknown_read_probe/products/${product}/reviews`, served: [404] },
    { path: `/v1/public/pk_unknown_read_probe/products/${product}/qa`, served: [404] },
  ];
  const routeAt = (n: number) => routes[n % routes.length] ?? { path: "", served: [] };

  async function burst(abusive: string) {
    const untilBoundary = WINDOW_MS - (Date.now() % WINDOW_MS);
    if (untilBoundary < 10_000) await sleep(untilBoundary + 250);
    const minute = clockMinute();
    const served: number[] = [];
    for (let n = 0; n < PUBLIC_READ_LIMIT; n++) {
      served.push((await http.send(publicRead(routeAt(n).path, abusive))).status);
    }
    const refused = [];
    for (let n = 0; n < extra; n++) {
      refused.push(await http.send(publicRead(routeAt(n).path, abusive)));
    }
    const spoofed: number[] = [];
    for (let n = 0; n < routes.length; n++) {
      const forwarded = `198.51.100.${n + 1}, ${abusive}`;
      spoofed.push((await http.send(publicRead(routeAt(n).path, forwarded))).status);
    }
    return { abusive, served, refused, spoofed, inOneMinute: clockMinute() === minute };
  }

  let attempts = 1;
  let run = await burst("203.0.113.100");
  while (!run.inOneMinute && attempts < READ_PROBE_ATTEMPTS) {
    run = await burst(`203.0.113.${100 + attempts}`);
    attempts += 1;
  }
  const { served, refused, spoofed } = run;
  checks.expect(
    `Public read limit: a burst of ${PUBLIC_READ_LIMIT + extra + routes.length} reads fits in one clock minute within ${READ_PROBE_ATTEMPTS} attempts`,
    run.inOneMinute,
    { attempts },
  );

  const where = `across ${environment.httpWorkers} HTTP worker(s)`;
  checks.equal(
    `Public read limit: one IP is served its first ${PUBLIC_READ_LIMIT} reads on ${routes.length} routes ${where}`,
    served.map((status, n) => routeAt(n).served.includes(status)),
    served.map(() => true),
  );
  checks.equal(
    `Public read limit: the same IP then gets 429 on every route, known public key or not, ${where}`,
    refused.map((result) => result.status),
    refused.map(() => 429),
  );
  const retryAfter = refused.map((result) => Number(result.headers["retry-after"]));
  checks.expect(
    "Public read limit: each 429 is no-store, names a Retry-After of 1 to 61 seconds and allows any origin",
    refused.every(
      (result, n) =>
        result.headers["cache-control"] === "no-store" &&
        result.headers["access-control-allow-origin"] === "*" &&
        result.headers["x-content-type-options"] === "nosniff" &&
        Number.isInteger(retryAfter[n]) &&
        (retryAfter[n] ?? 0) >= 1 &&
        (retryAfter[n] ?? 0) <= 61,
    ),
    { retryAfter: [...new Set(retryAfter)] },
  );
  checks.equal(
    "Public read limit: a rotated left-most X-Forwarded-For entry does not escape it (TRUST_PROXY_HOPS=1)",
    spoofed,
    spoofed.map(() => 429),
  );
  const neighbour = [];
  for (let n = 0; n < 6; n++) {
    neighbour.push((await http.send(publicRead(routeAt(n).path, `203.0.113.${91 + n}`))).status);
  }
  checks.equal(
    "Public read limit: other IPs are still served while the abusive IP is limited",
    neighbour.map((status, n) => routeAt(n).served.includes(status)),
    neighbour.map(() => true),
  );
  return {
    limitPerMinute: PUBLIC_READ_LIMIT,
    httpWorkers: environment.httpWorkers,
    routes: routes.length,
    attempts,
    served: served.length,
    refused: refused.length,
    retryAfterSeconds: [...new Set(retryAfter)],
    spoofed,
    neighbour,
  };
}

export async function runSoakSuite(
  environment: Environment,
  dataset: Dataset,
  mode: Mode,
  soakSecondsOverride: number | null,
  virtualClients: number,
): Promise<SuiteResult> {
  const started = performance.now();
  const checks = new Checks();
  const shape = SOAK_SHAPES[mode];
  const soakSeconds = soakSecondsOverride ?? shape.soakSeconds;
  const durationMs = soakSeconds * 1000;
  const http = createHttpClient(environment.port, 16);
  const closeHttp = environment.cleanup.defer("soak HTTP client", () => http.close());

  checks.equal(
    "Dataset: published reviews meet the mode's floor",
    dataset.publishedReviews >= (mode === "full" ? 100_000 : 2_000),
    true,
  );
  checks.equal("Dataset: tenants", dataset.tenants.length, mode === "full" ? 20 : 4);
  checks.equal(
    "Server role check (REQUIRE_STRICT_DB_ROLE=true) found no problem",
    environment.roleProblems,
    [],
  );

  checks.equal(
    "Migrations: every migration file applied to the throwaway database",
    environment.database.migrationsApplied,
    environment.database.migrationFiles,
  );
  const explain = await explainHotPaths(environment, dataset, checks);
  const burst = await perIpBurstProbe(http, dataset, checks);
  const publicReadLimit = await publicReadLimitProbe(http, environment, dataset, checks);
  const warmCarts = await prewarmCarts(http, environment, dataset, shape.warmCartsPerTenant);

  const loadInput = (workerIndex: number, clients: number, startAt: number, ms: number) => ({
    workerIndex,
    workerCount: LOAD_THREADS,
    clients,
    port: environment.port,
    env: environment.env,
    adminHmac: environment.secrets.adminHmac,
    shopifyClientId: environment.secrets.shopifyClientId,
    shopifyClientSecret: environment.secrets.shopifyClientSecret,
    commerceClientId: environment.secrets.commerceClientId,
    commerceClientSecret: environment.secrets.commerceClientSecret,
    tenants: dataset.tenants,
    warmCarts,
    startAtEpochMs: startAt,
    durationMs: ms,
    seed: 0x5eed + workerIndex + clients,
  });
  const baselineTraffic = mergeTraffic([
    await spawnLoadThread(
      loadInput(LOAD_THREADS, BASELINE_CLIENTS, Date.now() + 1_500, shape.baselineSeconds * 1000),
    ),
  ]);
  const baseline = {
    seconds: shape.baselineSeconds,
    virtualClients: BASELINE_CLIENTS,
    totalRequests: baselineTraffic.total,
    requestsPerSecond: Math.round(baselineTraffic.total / shape.baselineSeconds),
    pdp: summarizeLatency(classSamples(baselineTraffic, "pdp.")),
    cro: summarizeLatency(classSamples(baselineTraffic, "cro.")),
    admin: summarizeLatency(classSamples(baselineTraffic, "admin.")),
    all: summarizeLatency(classSamples(baselineTraffic, "")),
    statuses: statusBreakdown(baselineTraffic),
  };

  const memory: MemorySample[] = [];
  const pgActivity = { maxActive: 0, maxWaitingOnLock: 0, maxConnections: 0, samples: 0 };
  const pool = { maxWaiting: 0, maxTotal: 0, maxIdle: 0 };
  const loopDelay = monitorEventLoopDelay({ resolution: 10 });
  const ticks: { ms: number; errors: number; tenants: number }[] = [];
  const startAtEpochMs = Date.now() + 2_000;
  const sampleMemory = () => {
    const usage = process.memoryUsage();
    memory.push({
      atSec: Math.round((Date.now() - startAtEpochMs) / 100) / 10,
      rssMb: toMb(usage.rss + environment.httpWorkerRssBytes()),
      heapUsedMb: toMb(usage.heapUsed),
      externalMb: toMb(usage.external),
    });
  };
  const samplePg = async () => {
    const { rows } = await environment.database.owner.query<{
      active: number;
      waiting: number;
      total: number;
    }>(
      `select count(*) filter (where state = 'active')::int as active,
              count(*) filter (where wait_event_type = 'Lock')::int as waiting,
              count(*)::int as total
       from pg_stat_activity
       where datname = current_database() and usename = $1`,
      [environment.database.appRole],
    );
    const row = rows[0];
    if (!row) return;
    pgActivity.samples += 1;
    pgActivity.maxActive = Math.max(pgActivity.maxActive, row.active);
    pgActivity.maxWaitingOnLock = Math.max(pgActivity.maxWaitingOnLock, row.waiting);
    pgActivity.maxConnections = Math.max(pgActivity.maxConnections, row.total);
  };
  const samplePool = () => {
    pool.maxWaiting = Math.max(pool.maxWaiting, environment.appPool.waitingCount);
    pool.maxTotal = Math.max(pool.maxTotal, environment.appPool.totalCount);
    pool.maxIdle = Math.max(pool.maxIdle, environment.appPool.idleCount);
  };
  const abort = new AbortController();
  const cancel = (error: unknown) => abort.abort(error);
  const inFlight: Promise<unknown>[] = [];
  const watch = <T>(work: Promise<T>): Promise<T> => {
    inFlight.push(work);
    work.catch(cancel);
    return work;
  };
  let tickInFlight: Promise<void> | undefined;
  const runTick = () => {
    tickInFlight ??= (async () => {
      const tickStarted = performance.now();
      try {
        const summary = await environment.worker.runTick();
        ticks.push({
          ms: performance.now() - tickStarted,
          errors: summary.errors,
          tenants: summary.tenantsProcessed,
        });
      } finally {
        tickInFlight = undefined;
      }
    })();
    return tickInFlight;
  };
  const timers: NodeJS.Timeout[] = [];
  let outputs: SoakWorkerOutput[];
  let imports: ImportOutcome[];
  let loadAverageAtStart: number[];
  let serverLoopUtilization: number[];
  try {
    const threads = Array.from({ length: LOAD_THREADS }, (_, workerIndex) =>
      watch(
        spawnLoadThread(
          loadInput(workerIndex, virtualClients / LOAD_THREADS, startAtEpochMs, durationMs),
          abort.signal,
        ),
      ),
    );

    await delay(Math.max(0, startAtEpochMs - Date.now()), undefined, { signal: abort.signal });
    loadAverageAtStart = loadavg();
    const loopsAtStart = environment.serverLoops();
    loopDelay.enable();
    sampleMemory();
    timers.push(
      setInterval(sampleMemory, shape.memorySampleMs),
      setInterval(() => void samplePg().catch(() => {}), 1_000),
      setInterval(samplePool, 20),
      setInterval(() => void runTick().catch(cancel), WORKER_TICK_MS),
    );
    void runTick().catch(cancel);

    const csv = okendoCsv(shape.csvRows);
    const xml = powerReviewsXml(shape.xmlRows);
    await delay(durationMs * 0.25, undefined, { signal: abort.signal });
    const importing = watch(
      Promise.all([
        runImport(http, environment, dataset.pilot, "okendo", shape.csvRows, csv, startAtEpochMs),
        runImport(
          http,
          environment,
          dataset.pilot,
          "powerreviews_xml",
          shape.xmlRows,
          xml,
          startAtEpochMs,
        ),
      ]),
    );
    [outputs, imports] = await Promise.all([Promise.all(threads), importing]);
    serverLoopUtilization = environment
      .serverLoops()
      .map(
        (loop, index) =>
          Math.round(
            performance.eventLoopUtilization(loop, loopsAtStart[index]).utilization * 1000,
          ) / 1000,
      );
    for (const timer of timers) clearInterval(timer);
    sampleMemory();
    loopDelay.disable();
    await tickInFlight;
    await environment.worker.runTick();
  } catch (error) {
    cancel(error);
    throw abort.signal.reason;
  } finally {
    abort.abort();
    for (const timer of timers) clearInterval(timer);
    loopDelay.disable();
    await closeHttp();
    await Promise.allSettled([...inFlight, tickInFlight]);
  }

  const traffic = mergeTraffic(outputs);
  const breakdown = statusBreakdown(traffic);
  const perGroup: Record<string, { latency: LatencySummary; statuses: Record<string, number> }> =
    {};
  for (const name of [...traffic.byGroup.keys()].toSorted()) {
    const entry = traffic.byGroup.get(name);
    if (!entry) continue;
    perGroup[name] = {
      latency: summarizeLatency(entry.ms),
      statuses: Object.fromEntries(
        [...entry.statuses].toSorted(([a], [b]) => a - b).map(([s, c]) => [String(s), c]),
      ),
    };
  }
  const importWindow = {
    from: Math.min(...imports.map((entry) => entry.startedAtMs)),
    to: Math.max(...imports.map((entry) => entry.finishedAtMs)),
  };
  const classes = {
    pdp: summarizeLatency(classSamples(traffic, "pdp.")),
    cro: summarizeLatency(classSamples(traffic, "cro.")),
    croWarm: summarizeLatency(
      [...traffic.byGroup].flatMap(([name, entry]) =>
        name.endsWith(".warm") && name.startsWith("cro.") ? entry.ms : [],
      ),
    ),
    croCold: summarizeLatency(
      [...traffic.byGroup].flatMap(([name, entry]) =>
        name.endsWith(".cold") && name.startsWith("cro.") ? entry.ms : [],
      ),
    ),
    qaAndCollection: summarizeLatency([
      ...classSamples(traffic, "qa."),
      ...classSamples(traffic, "collect."),
    ]),
    admin: summarizeLatency(classSamples(traffic, "admin.")),
    all: summarizeLatency(classSamples(traffic, "")),
  };
  const duringImport = {
    windowMs: importWindow,
    pdp: summarizeLatency(classSamples(traffic, "pdp.", { ...importWindow, inside: true })),
    cro: summarizeLatency(classSamples(traffic, "cro.", { ...importWindow, inside: true })),
    pdpOutside: summarizeLatency(classSamples(traffic, "pdp.", { ...importWindow, inside: false })),
    croOutside: summarizeLatency(classSamples(traffic, "cro.", { ...importWindow, inside: false })),
  };

  const share = (prefixes: readonly string[]) =>
    Math.round(
      (prefixes.reduce((sum, prefix) => sum + classSamples(traffic, prefix).length, 0) /
        Math.max(1, traffic.total)) *
        1000,
    ) / 10;
  const mix = {
    pdpPercent: share(["pdp."]),
    croPercent: share(["cro."]),
    qaAndCollectionPercent: share(["qa.", "collect."]),
    adminPercent: share(["admin."]),
  };

  const third = Math.max(1, Math.floor(memory.length / 3));
  const rssEarly = mean(memory.slice(0, third).map((sample) => sample.rssMb));
  const rssLate = mean(memory.slice(-third).map((sample) => sample.rssMb));
  const heapEarly = mean(memory.slice(0, third).map((sample) => sample.heapUsedMb));
  const heapLate = mean(memory.slice(-third).map((sample) => sample.heapUsedMb));
  const writeThrottled = [
    "collect.verified_buyer_write",
    "collect.onsite_write",
    "qa.question_write",
  ].reduce((sum, name) => sum + (traffic.byGroup.get(name)?.statuses.get(429) ?? 0), 0);
  const tickErrors = ticks.reduce((sum, tick) => sum + tick.errors, 0);

  checks.expect("Soak: requests were served", traffic.total > 0, `${traffic.total} requests`);
  checks.equal("Soak: zero network errors (ECONNRESET, timeouts)", traffic.networkErrors, {});
  checks.equal("Soak: zero 5xx responses", breakdown["5xx"], 0);
  checks.equal(
    "Soak: zero responses outside each route's expected statuses",
    traffic.unexpected,
    [],
  );
  checks.equal(
    "Soak: rotating shopper IPs are never rate limited (0 x 429 on writes)",
    writeThrottled,
    0,
  );
  checks.expect(
    `Soak: Checkout CRO p99 under the ${CRO_P99_HARD_GATE_MS} ms hard gate`,
    classes.cro.count > 0 && classes.cro.p99 < CRO_P99_HARD_GATE_MS,
    `p99 ${classes.cro.p99} ms over ${classes.cro.count} renders`,
  );
  for (const entry of imports) {
    checks.equal(`Import ${entry.format}: HTTP 200 mid-soak`, entry.status, 200);
    checks.equal(`Import ${entry.format}: every row created`, entry.created, entry.rows);
  }
  checks.expect(
    `Import window: Checkout CRO p99 stays under ${CRO_P99_HARD_GATE_MS} ms`,
    duringImport.cro.count > 0 && duringImport.cro.p99 < CRO_P99_HARD_GATE_MS,
    `p99 ${duringImport.cro.p99} ms over ${duringImport.cro.count} renders (outside window ${duringImport.croOutside.p99} ms)`,
  );
  checks.expect(
    `Import window: PDP p99 stays under ${PDP_IMPORT_P99_LIMIT_MS} ms`,
    duringImport.pdp.count > 0 && duringImport.pdp.p99 < PDP_IMPORT_P99_LIMIT_MS,
    `p99 ${duringImport.pdp.p99} ms over ${duringImport.pdp.count} reads (outside window ${duringImport.pdpOutside.p99} ms)`,
  );
  checks.expect(
    `Memory: RSS of the last third is within ${RSS_GROWTH_LIMIT}x of the first third`,
    rssLate <= rssEarly * RSS_GROWTH_LIMIT,
    `first third ${rssEarly.toFixed(1)} MB, last third ${rssLate.toFixed(1)} MB`,
  );
  const meanTickMs = mean(ticks.map((tick) => tick.ms));
  const expectedTicks = Math.max(
    1,
    Math.floor(durationMs / (meanTickMs + WORKER_TICK_MS * TICK_GAP_ALLOWANCE)),
  );
  checks.expect(
    "Worker: ticked through the soak without skipping an interval",
    ticks.length >= expectedTicks,
    `${ticks.length} ticks, mean ${Math.round(meanTickMs)} ms, expected at least ${expectedTicks}`,
  );
  checks.equal(
    "Worker: zero stage errors",
    { tickErrors, stages: environment.outbound.workerErrors },
    { tickErrors: 0, stages: [] },
  );
  checks.expect(
    "PostgreSQL: active application-role connections stay within the pool",
    pgActivity.maxConnections <= environment.poolMax,
    `max ${pgActivity.maxConnections} connections, pool max ${environment.poolMax}`,
  );
  checks.equal(
    "Outbound guard: no non-loopback fetch attempted",
    environment.outbound.blockedFetches,
    [],
  );

  return {
    id: "soak",
    title: "Suite 1: 100k-row sustained mixed HTTP + worker load and soak",
    checks: checks.list,
    durationMs: Math.round(performance.now() - started),
    metrics: {
      dataset: {
        mode,
        tenants: dataset.tenants.length,
        publishedReviews: dataset.publishedReviews,
        pendingReviews: dataset.pendingReviews,
        qaPairs: dataset.qaPairs,
        productGroups: dataset.productGroups,
        syndicationTargets: dataset.syndicationTargets,
        pilotPublished: dataset.pilot.published,
        seedMs: dataset.seedMs,
        bulkInsertMs: dataset.bulkInsertMs,
        analyzeMs: dataset.analyzeMs,
      },
      explain,
      burst,
      publicReadLimit,
      baseline,
      soak: {
        seconds: soakSeconds,
        virtualClients,
        loadThreads: LOAD_THREADS,
        totalRequests: traffic.total,
        requestsPerSecond: Math.round(traffic.total / soakSeconds),
        statuses: breakdown,
        mix,
        classes,
        perGroup,
        gates: {
          croP99TargetMs: CRO_P99_TARGET_MS,
          croP99TargetMet: classes.cro.p99 < CRO_P99_TARGET_MS,
          croP99HardGateMs: CRO_P99_HARD_GATE_MS,
        },
        networkErrors: traffic.networkErrors,
        unexpected: traffic.unexpected,
      },
      imports: { outcomes: imports, duringImport },
      memory: {
        samples: memory,
        rssFirstThirdMb: Math.round(rssEarly * 10) / 10,
        rssLastThirdMb: Math.round(rssLate * 10) / 10,
        heapFirstThirdMb: Math.round(heapEarly * 10) / 10,
        heapLastThirdMb: Math.round(heapLate * 10) / 10,
        note:
          environment.httpWorkers === 1
            ? "The server and the harness share one process. Load threads have their own heaps but count in RSS."
            : "RSS sums the harness process, which holds the load threads, and every HTTP worker process. Heap is the harness alone.",
      },
      postgres: pgActivity,
      pool: { max: environment.poolMax, ...pool },
      httpWorkers: environment.httpWorkers,
      serverEventLoopUtilization: Math.round(mean(serverLoopUtilization) * 1000) / 1000,
      serverEventLoopUtilizationPerProcess: serverLoopUtilization,
      host: {
        logicalCpus: availableParallelism(),
        loadAverageAtStart,
        loadAverageAtEnd: loadavg(),
        note: "The load threads, the server and PostgreSQL share this host with other workloads.",
      },
      eventLoopDelayMs: {
        p50: Math.round(loopDelay.percentile(50) / 1e4) / 100,
        p99: Math.round(loopDelay.percentile(99) / 1e4) / 100,
        max: Math.round(loopDelay.max / 1e4) / 100,
      },
      worker: {
        ticks: ticks.length,
        tickMs: summarizeLatency(ticks.map((tick) => tick.ms)),
        tickErrors,
        hostMetafieldWrites: environment.outbound.hostMetafieldWrites,
        widgetMetafieldWrites: environment.outbound.widgetMetafieldWrites,
        cdnPurges: environment.outbound.cdnPurges,
        storefrontRevalidations: environment.outbound.storefrontRevalidations,
        syndicationRequests: environment.outbound.syndication.length,
        outboundWebhooks: environment.outbound.outboundWebhooks,
      },
    },
  };
}
