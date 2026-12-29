import {
  SHOPIFY_DEPLOYMENT,
  Secret,
  createFetchRouter,
  parseShopDomain,
  parseTenantKey,
  shopifyHost,
  type HostAdapter,
} from "@archwayai/host-kit";
import { createHmac, randomUUID } from "node:crypto";
import type { Db } from "../../src/store/db.ts";
import { createHostOAuthHandler } from "../../src/api/host-oauth.ts";
import { mintCollectionLinkToken } from "../../src/domain/collection-link.ts";
import { createRatingSyncService } from "../../src/service/rating-sync.ts";
import {
  createRetailSyndicationDeliveryService,
  SYNDICATION_DISPATCH_LEASE_MS,
} from "../../src/service/retail-syndication-delivery.ts";
import { createPostgresTokenCustody } from "../../src/store/token-custody.ts";
import type { Environment, LoadtestSecrets } from "./bootstrap.ts";
import {
  createFixtureTenant,
  fixedOffsetClock,
  LEAD,
  publishReview,
  WEBHOOK_STORM_FIXTURE,
} from "./fixtures.ts";
import { CHECKOUT_SLOT, type Dataset, type SeededTenant } from "./seed.ts";
import {
  adminCall,
  Checks,
  createHttpClient,
  field,
  nowSeconds,
  parseJson,
  runConcurrently,
  shopifyRenderCall,
  shopifyWebhookCall,
  sleep,
  type HttpClient,
  type HttpResult,
  type Mode,
  type SuiteResult,
} from "./support.ts";

interface IsolationShape {
  readonly workers: number;
  readonly iterations: number;
  readonly redactTrials: number;
  readonly raceTrials: number;
}

const SHAPES: Readonly<Record<Mode, IsolationShape>> = {
  full: { workers: 40, iterations: 200, redactTrials: 10, raceTrials: 8 },
  quick: { workers: 8, iterations: 30, redactTrials: 4, raceTrials: 3 },
};

const PUBLIC_PARTNER_IP = "93.184.216.34";

function listOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** A different shopper address for each read, so the sweep stays under the public read limit. */
const shopper = (worker: number, iteration: number) => ({
  "x-forwarded-for": `10.${200 + (worker % 50)}.${(iteration >> 8) & 255}.${iteration & 255}`,
});

async function rlsIsolationSweep(
  environment: Environment,
  dataset: Dataset,
  shape: IsolationShape,
  http: HttpClient,
  checks: Checks,
) {
  const { owner } = environment.database;
  const reviewOwner = new Map<string, string>();
  for (const row of (
    await owner.query<{ id: string; tenantId: string }>(
      `select id, tenant_id as "tenantId" from review`,
    )
  ).rows) {
    reviewOwner.set(row.id, row.tenantId);
  }
  const questionOwner = new Map<string, string>();
  for (const row of (
    await owner.query<{ id: string; tenantId: string }>(
      `select id, tenant_id as "tenantId" from product_question`,
    )
  ).rows) {
    questionOwner.set(row.id, row.tenantId);
  }
  const pendingOf = new Map<string, string>();
  for (const row of (
    await owner.query<{ id: string; tenantId: string }>(
      `select distinct on (tenant_id) id, tenant_id as "tenantId"
       from review where state = 'pending' order by tenant_id, id`,
    )
  ).rows) {
    pendingOf.set(row.tenantId, row.id);
  }

  const tenants = dataset.tenants;
  const tally = {
    requests: 0,
    recordsChecked: 0,
    crossTenantProbes: 0,
    crossTenantRefused: 0,
    leaks: [] as string[],
    unexpectedStatuses: [] as string[],
  };
  const leak = (what: string) => {
    if (tally.leaks.length < 10) tally.leaks.push(what);
  };
  const expectStatus = (probe: string, result: HttpResult, allowed: readonly number[]) => {
    tally.requests += 1;
    if (!allowed.includes(result.status) && tally.unexpectedStatuses.length < 10) {
      tally.unexpectedStatuses.push(`${probe}: ${result.status} ${result.error ?? ""}`);
    }
    return result.status === 200;
  };
  const admin = (tenant: SeededTenant, path: string) =>
    http.send(
      adminCall({
        secret: environment.secrets.adminHmac,
        method: "GET",
        path,
        tenantId: tenant.id,
      }),
    );
  const ownedBy = (
    kind: string,
    owners: Map<string, string>,
    tenant: SeededTenant,
    ids: unknown[],
  ) => {
    for (const id of ids) {
      tally.recordsChecked += 1;
      if (typeof id !== "string" || owners.get(id) !== tenant.id) {
        leak(`${kind} ${String(id)} returned to ${tenant.label}`);
      }
    }
  };
  const refused = (probe: string, result: HttpResult) => {
    tally.requests += 1;
    tally.crossTenantProbes += 1;
    if (result.status === 404) tally.crossTenantRefused += 1;
    else leak(`${probe} answered ${result.status}`);
  };

  await runConcurrently(shape.workers, async (worker) => {
    for (let iteration = 0; iteration < shape.iterations; iteration++) {
      const tenant = tenants[(worker + iteration) % tenants.length];
      const other =
        tenants[(worker + iteration + 1 + (iteration % (tenants.length - 1))) % tenants.length];
      if (!tenant || !other || tenant.id === other.id) continue;
      switch (iteration % 6) {
        case 0: {
          const result = await http.send({
            method: "GET",
            path: `/v1/${tenant.publicKey}/products/${tenant.hot[0]}/reviews?limit=10`,
            headers: shopper(worker, iteration),
          });
          if (expectStatus("pdp", result, [200])) {
            ownedBy(
              "review",
              reviewOwner,
              tenant,
              listOf(field(parseJson(result), "reviews")).map((review) => field(review, "id")),
            );
          }
          break;
        }
        case 1: {
          const result = await admin(tenant, "/v1/admin/moderation/queue");
          if (expectStatus("moderation queue", result, [200])) {
            ownedBy(
              "queued review",
              reviewOwner,
              tenant,
              listOf(parseJson(result)).map((item) => field(item, "review", "id")),
            );
          }
          break;
        }
        case 2:
          refused(
            "public review by another tenant's id",
            await http.send({
              method: "GET",
              path: `/v1/${tenant.publicKey}/reviews/${other.sampleReviewId}`,
              headers: shopper(worker, iteration),
            }),
          );
          break;
        case 3:
          refused(
            "moderation item by another tenant's id",
            await admin(tenant, `/v1/admin/moderation/items/${pendingOf.get(other.id)}`),
          );
          break;
        case 4: {
          if (iteration % 12 === 4) {
            const result = await admin(tenant, "/v1/admin/product-groups");
            if (expectStatus("product groups", result, [200])) {
              for (const group of listOf(field(parseJson(result), "groups"))) {
                tally.recordsChecked += 1;
                const key = field(group, "groupKey");
                if (typeof key !== "string" || !tenant.groupKeys.includes(key)) {
                  leak(`group ${String(key)} returned to ${tenant.label}`);
                }
              }
            }
          } else {
            const result = await http.send({
              method: "GET",
              path: `/v1/public/${tenant.publicKey}/products/${dataset.pilot.hot[0]}/group-reviews`,
              headers: shopper(worker, iteration),
            });
            if (expectStatus("group reviews", result, [200])) {
              ownedBy(
                "group review",
                reviewOwner,
                tenant,
                listOf(field(parseJson(result), "reviews")).map((review) => field(review, "id")),
              );
            }
          }
          break;
        }
        default: {
          const result = await admin(tenant, "/v1/admin/qa/questions?state=published");
          if (expectStatus("admin questions", result, [200, 402])) {
            ownedBy(
              "question",
              questionOwner,
              tenant,
              listOf(field(parseJson(result), "questions")).map((question) =>
                field(question, "id"),
              ),
            );
          }
        }
      }
    }
  });

  const clients: Db[] = [];
  let leakedSettings = 0;
  try {
    for (let i = 0; i < environment.config.databasePoolMax; i++) {
      clients.push(await environment.appPool.connect());
    }
    for (const client of clients) {
      const { rows } = await client.query<{ clear: boolean }>(`
        select nullif(current_setting('app.workspace_id', true), '') is null
           and nullif(current_setting('app.tenant_id', true), '') is null as clear
      `);
      if (!rows[0]?.clear) leakedSettings++;
    }
  } finally {
    for (const client of clients) client.release();
  }

  checks.equal("RLS isolation: zero cross-tenant records returned", tally.leaks, []);
  checks.equal(
    "RLS isolation: every probe answered an expected status",
    tally.unexpectedStatuses,
    [],
  );
  checks.expect(
    "RLS isolation: records were actually compared",
    tally.recordsChecked > shape.workers * shape.iterations,
    `${tally.recordsChecked} records over ${tally.requests} requests`,
  );
  checks.equal(
    "RLS isolation: every cross-tenant id probe answered 404",
    tally.crossTenantRefused,
    tally.crossTenantProbes,
  );
  checks.equal(
    "RLS isolation: inspected primary application pool connections have neither app.workspace_id nor app.tenant_id set",
    leakedSettings,
    0,
  );
  return {
    workers: shape.workers,
    iterations: shape.iterations,
    tenants: tenants.length,
    ...tally,
  };
}

async function retryWhileInFlight(
  http: HttpClient,
  call: () => ReturnType<typeof shopifyWebhookCall>,
) {
  let result = await http.send(call());
  for (let attempt = 0; attempt < 20 && result.status === 503; attempt++) {
    await sleep(50);
    result = await http.send(call());
  }
  return result;
}

async function raceRedactVersusSubmit(
  environment: Environment,
  trials: number,
  http: HttpClient,
  checks: Checks,
) {
  const tenant = await createFixtureTenant(environment, "race-redact", "scale");
  const outcomes: string[] = [];
  let leaked = 0;
  for (let trial = 0; trial < trials; trial++) {
    const orderId = String(880_000 + trial);
    const customerId = String(990_000 + trial);
    const email = `race-buyer-${trial}@example.com`;
    await environment.deps.requests.recordOrderCreated(tenant.id, {
      orderId,
      customerId,
      email,
      displayName: "Race Buyer",
      hasMarketingConsent: true,
      isTestOrder: false,
      items: [
        { lineItemId: `line-${trial}`, productId: "race-product", title: "Race", imageUrl: null },
      ],
    });
    const token = mintCollectionLinkToken(environment.config.keyring, {
      tenantId: tenant.id,
      requestId: randomUUID(),
      orderId,
      boundIdentity: { customerId, emailHmac: null },
    });
    const webhookId = randomUUID();
    const redact = () =>
      shopifyWebhookCall({
        secret: environment.secrets.shopifyClientSecret,
        topic: "customers/redact",
        shopDomain: tenant.shopKey,
        webhookId,
        body: {
          shop_id: 1,
          shop_domain: tenant.shopKey,
          customer: { id: Number(customerId), email },
          orders_to_redact: [Number(orderId)],
        },
      });
    const submit = async () => {
      await sleep(trial % 3);
      return http.send({
        method: "POST",
        path: `/v1/collect/${token}/submit`,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          productId: "race-product",
          rating: 5,
          body: `Race review ${trial}: submitted while the customer is being redacted.`,
        }),
      });
    };
    const [redacted, submitted] = await Promise.all([retryWhileInFlight(http, redact), submit()]);
    const late = await http.send({
      method: "POST",
      path: `/v1/collect/${token}/submit`,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        productId: "race-product",
        rating: 4,
        body: "Late submit after redaction.",
      }),
    });
    const { rows } = await environment.database.owner.query<{ n: number }>(
      `select count(*)::int as n from review
       where tenant_id = $1 and (order_id = $2 or author_customer_id = $3) and state <> 'erased'`,
      [tenant.id, orderId, customerId],
    );
    leaked += rows[0]?.n ?? 0;
    outcomes.push(`redact ${redacted.status} / submit ${submitted.status} / late ${late.status}`);
  }
  checks.equal(
    `Race 1 customers/redact vs submitByToken: 0 leaked reviews in ${trials} trials`,
    leaked,
    0,
  );
  checks.expect(
    "Race 1: every redact answered 200, every submit 201 or 404, every late submit 404",
    outcomes.every((outcome) => /^redact 200 \/ submit (201|404) \/ late 404$/.test(outcome)),
    [...new Set(outcomes)],
  );
  return { trials, leaked, outcomes };
}

function fakeShopifyOAuthHost(
  shop: string,
  shopId: string,
  appOrigin: string,
  secrets: LoadtestSecrets,
): HostAdapter {
  const domain = parseShopDomain(shop);
  const tenantKey = parseTenantKey({
    host: "shopify",
    deployment: SHOPIFY_DEPLOYMENT,
    kind: "shop",
    shopId,
  });
  if (!domain.ok || !tenantKey.ok) throw new Error("Invalid OAuth race fixture");
  const host = shopifyHost({
    appOrigin,
    clientId: secrets.shopifyClientId,
    clientSecret: new Secret(secrets.shopifyClientSecret),
    scopes: ["read_orders"],
    router: createFetchRouter(),
  });
  const library = host.api(domain.value);
  if (!library) throw new Error("Shopify API unavailable for OAuth race fixture");
  const expires = new Date(Date.now() + 3_600_000);
  const api = {
    utils: library.utils,
    auth: {
      begin: async ({ callbackPath }: { callbackPath: string }) => {
        const headers = new Headers({
          location: `https://${shop}/admin/oauth/authorize?state=initial&redirect_uri=${appOrigin}${callbackPath}`,
        });
        headers.append("set-cookie", "shopify_app_state=initial; Path=/; Secure; HttpOnly");
        return new Response(null, { status: 302, headers });
      },
      callback: async () => ({
        session: {
          accessToken: `race-access-${randomUUID()}`,
          scope: "read_orders",
          expires,
          refreshToken: `race-refresh-${randomUUID()}`,
          refreshTokenExpires: expires,
        },
        headers: new Headers({ "set-cookie": "shopify_app_state=; Path=/; Max-Age=0" }),
      }),
    },
    clients: {
      Graphql: class {
        request = async () => ({
          data: {
            shop: { id: `gid://shopify/Shop/${shopId}`, myshopifyDomain: shop },
            currentAppInstallation: { accessScopes: [{ handle: "read_orders" }] },
          },
        });
      },
    },
  } as unknown as NonNullable<ReturnType<HostAdapter["api"]>>;
  return {
    ...host,
    api: () => api,
    withRoute: (fn) => fn(),
    tenantKey: () => tenantKey,
  };
}

async function raceShopRedactVersusReinstall(
  environment: Environment,
  trials: number,
  http: HttpClient,
  checks: Checks,
) {
  const { owner } = environment.database;
  const appOrigin = environment.env.APP_BASE_URL ?? "";
  const custody = createPostgresTokenCustody({
    pool: environment.appPool,
    keyring: environment.config.keyring,
    clock: environment.deps.clock,
  });
  const outcomes: string[] = [];
  const violations: string[] = [];
  const shops: string[] = [];
  for (let trial = 0; trial < trials; trial++) {
    const tenant = await createFixtureTenant(environment, "race-reinstall", "scale");
    shops.push(tenant.shopKey);
    const shopId = String(700_000_000 + trial);
    for (let i = 0; i < 3; i++)
      await publishReview(environment, tenant.id, `reinstall-${trial}-${i}`);
    await owner.query("update tenant set uninstalled_at = now() where id = $1", [tenant.id]);
    await owner.query(
      `update host_install set install_state = 'uninstalled', uninstalled_at = now(), deployment = $2
       where tenant_id = $1`,
      [tenant.id, shopId],
    );
    const oauth = createHostOAuthHandler({
      pool: environment.appPool,
      keyring: environment.config.keyring,
      custody,
      clock: environment.deps.clock,
      appBaseUrl: appOrigin,
      hosts: {
        shopify: fakeShopifyOAuthHost(tenant.shopKey, shopId, appOrigin, environment.secrets),
      },
    });
    const begun = await oauth(
      new Request(`${appOrigin}/v1/auth/shopify/install?shop=${tenant.shopKey}`),
    );
    const cookie = begun.headers
      .getSetCookie()
      .find((value) => value.includes("reviews_oauth"))
      ?.split(";", 1)[0];
    if (begun.status !== 302 || !cookie) {
      violations.push(`trial ${trial}: install begin answered ${begun.status}`);
      continue;
    }
    const webhookId = randomUUID();
    const redact = () =>
      shopifyWebhookCall({
        secret: environment.secrets.shopifyClientSecret,
        topic: "shop/redact",
        shopDomain: tenant.shopKey,
        webhookId,
        body: { shop_id: Number(shopId), shop_domain: tenant.shopKey },
      });
    const reinstall = async () => {
      await sleep(trial * 15);
      const callback = new URL("/v1/auth/shopify/callback", appOrigin);
      callback.searchParams.set("code", "race-code");
      callback.searchParams.set("shop", tenant.shopKey);
      callback.searchParams.set("state", "initial");
      callback.searchParams.set("timestamp", String(nowSeconds()));
      callback.searchParams.set(
        "hmac",
        createHmac("sha256", environment.secrets.shopifyClientSecret)
          .update(callback.searchParams.toString())
          .digest("hex"),
      );
      return oauth(new Request(callback, { headers: { cookie } }));
    };
    const [redacted, reinstalled] = await Promise.all([http.send(redact()), reinstall()]);
    const reinstallBody: unknown = await reinstalled.json().catch(() => null);
    const state = await owner.query<{
      uninstalled: boolean;
      redactRequested: boolean;
      redacted: boolean;
      installState: string;
      liveReviews: number;
      grants: number;
    }>(
      `select t.uninstalled_at is not null as uninstalled,
              t.redact_requested_at is not null as "redactRequested",
              t.redacted_at is not null as redacted,
              i.install_state as "installState",
              (select count(*)::int from review r where r.tenant_id = t.id and r.state <> 'erased') as "liveReviews",
              (select count(*)::int from host_token_custody c where c.shop_domain = $2) as grants
       from tenant t join host_install i on i.tenant_id = t.id where t.id = $1`,
      [tenant.id, tenant.shopKey],
    );
    const row = state.rows[0];
    const summary = `redact ${redacted.status} ${String(field(parseJson(redacted), "outcome"))} / reinstall ${reinstalled.status} ${String(field(reinstallBody, "error") ?? "ok")}`;
    outcomes.push(summary);
    if (!row) {
      violations.push(`trial ${trial}: tenant row missing`);
      continue;
    }
    if (![200, 503].includes(redacted.status)) violations.push(`trial ${trial}: ${summary}`);
    if (reinstalled.status === 200) {
      if (row.uninstalled || row.redactRequested || row.installState !== "installed") {
        violations.push(`trial ${trial}: reinstall 200 but tenant is ${JSON.stringify(row)}`);
      }
    } else if (reinstalled.status === 409) {
      if (field(reinstallBody, "error") !== "redaction_in_progress" || row.grants !== 0) {
        violations.push(`trial ${trial}: reinstall 409 left ${JSON.stringify(row)}`);
      }
    } else {
      violations.push(`trial ${trial}: ${summary}`);
    }
    if (row.redactRequested && !row.redacted && row.installState === "installed") {
      violations.push(`trial ${trial}: installed while redaction is in progress`);
    }
  }
  const { blockedFetches } = environment.outbound;
  const hostProbesRefused = blockedFetches.filter((url) =>
    shops.some((shop) => url.startsWith(`https://${shop}/admin/api/`)),
  ).length;
  const unrelated = blockedFetches.filter(
    (url) => !shops.some((shop) => url.startsWith(`https://${shop}/admin/api/`)),
  );
  blockedFetches.length = 0;
  blockedFetches.push(...unrelated);
  checks.equal(
    `Race 2 shop/redact vs OAuth reinstall: clean serialization in ${trials} trials`,
    violations,
    [],
  );
  return { trials, outcomes, violations, hostProbesRefused };
}

async function raceAffiliation(
  environment: Environment,
  trials: number,
  http: HttpClient,
  checks: Checks,
) {
  const tenant = await createFixtureTenant(environment, "race-affiliation", "scale");
  const outcomes: string[] = [];
  const cleared: string[] = [];
  for (let trial = 0; trial < trials; trial++) {
    const reviewId = await publishReview(environment, tenant.id, `affiliation-${trial}`);
    const call = (role: "lead" | "moderator", affiliation: string) =>
      http.send(
        adminCall({
          secret: environment.secrets.adminHmac,
          method: "POST",
          path: `/v1/admin/reviews/${reviewId}/affiliation`,
          tenantId: tenant.id,
          role,
          body: {
            affiliation,
            reason: `Race trial ${trial}`,
            commandId: `race-${role}-${randomUUID()}`,
          },
        }),
      );
    const [lead, moderator] = await Promise.all([
      call("lead", "employee"),
      call("moderator", "none"),
    ]);
    const lateModerator = await call("moderator", "none");
    const { rows } = await environment.database.owner.query<{ affiliation: string }>(
      "select affiliation::text as affiliation from review where id = $1",
      [reviewId],
    );
    outcomes.push(
      `lead ${lead.status} / moderator ${moderator.status} / late moderator ${lateModerator.status}`,
    );
    if (rows[0]?.affiliation !== "employee") cleared.push(`${reviewId}: ${rows[0]?.affiliation}`);
  }
  checks.equal(
    `Race 3 lead vs moderator affiliation: flag never cleared in ${trials} trials`,
    cleared,
    [],
  );
  checks.expect(
    "Race 3: lead 200, concurrent moderator 200 (no-op) or 403, late moderator 403",
    outcomes.every((outcome) =>
      /^lead 200 \/ moderator (200|403) \/ late moderator 403$/.test(outcome),
    ),
    [...new Set(outcomes)],
  );
  return { trials, outcomes };
}

async function raceColdRenders(
  environment: Environment,
  dataset: Dataset,
  trials: number,
  http: HttpClient,
  checks: Checks,
) {
  const results: { statuses: number[]; variants: string[]; exposures: number }[] = [];
  for (let trial = 0; trial < trials; trial++) {
    const cartToken = `lt-race-cart-${randomUUID()}`;
    const renders = await runConcurrently(20, () =>
      http.send(
        shopifyRenderCall({
          clientId: environment.secrets.shopifyClientId,
          clientSecret: environment.secrets.shopifyClientSecret,
          shopDomain: dataset.pilot.shopKey,
          cart: { slot: CHECKOUT_SLOT, cartToken, productId: dataset.pilot.hot[0] ?? "p-0001" },
        }),
      ),
    );
    const { rows } = await environment.database.owner.query<{ n: number }>(
      "select count(*)::int as n from checkout_cro_exposure where tenant_id = $1 and cart_token = $2",
      [dataset.pilot.id, cartToken],
    );
    results.push({
      statuses: [...new Set(renders.map((render) => render.status))],
      variants: [
        ...new Set(
          renders.map((render) =>
            String(field(parseJson(render), "meta", "experiment", "variantKey")),
          ),
        ),
      ],
      exposures: rows[0]?.n ?? 0,
    });
  }
  checks.expect(
    `Race 4 cold renders: 20 parallel renders give 1 sticky variant and 1 exposure row (${trials} trials)`,
    results.every(
      (result) =>
        result.statuses.length === 1 &&
        result.statuses[0] === 200 &&
        result.variants.length === 1 &&
        result.variants[0] !== "undefined" &&
        result.exposures === 1,
    ),
    results,
  );
  return { trials, results };
}

const outcomeOf = (result: HttpResult) =>
  `${result.status} ${String(field(parseJson(result), "outcome"))}`;

const settledStatus = (settled: PromiseSettledResult<HttpResult>) =>
  settled.status === "fulfilled" ? settled.value.status : 0;

const acknowledge = async () => {};

async function raceWebhookStorm(environment: Environment, http: HttpClient, checks: Checks) {
  const tenant = await createFixtureTenant(environment, WEBHOOK_STORM_FIXTURE.tenantLabel, "scale");
  const { owner } = environment.database;
  const before = await owner.query<{ n: number }>(
    "select count(*)::int as n from host_webhook_delivery",
  );
  const webhookId = randomUUID();
  const delivery = () =>
    shopifyWebhookCall({
      secret: environment.secrets.shopifyClientSecret,
      topic: "orders/create",
      shopDomain: tenant.shopKey,
      webhookId,
      body: {
        id: WEBHOOK_STORM_FIXTURE.orderId,
        email: "storm-buyer@example.com",
        buyer_accepts_marketing: true,
        line_items: [{ id: 1, product_id: 2, title: "Storm item" }],
      },
    });
  const first = await runConcurrently(20, () => http.send(delivery()));
  const firstOutcomes = first.map(outcomeOf);
  const retried: string[] = [];
  for (const result of first) {
    if (result.status === 503) retried.push(outcomeOf(await retryWhileInFlight(http, delivery)));
  }
  const processed = firstOutcomes.filter((outcome) => outcome === "200 processed").length;
  const duplicates =
    firstOutcomes.filter((outcome) => outcome === "200 duplicate").length +
    retried.filter((outcome) => outcome === "200 duplicate").length;
  const orders = await owner.query<{ n: number }>(
    "select count(*)::int as n from review_request_order where tenant_id = $1",
    [tenant.id],
  );
  const after = await owner.query<{ n: number; processed: number }>(
    `select count(*)::int as n, count(*) filter (where state = 'processed')::int as processed
     from host_webhook_delivery`,
  );
  const ledgerRows = (after.rows[0]?.n ?? 0) - (before.rows[0]?.n ?? 0);
  checks.equal(
    "Race 5 webhook storm: exactly 1 of 20 identical deliveries is processed",
    processed,
    1,
  );
  checks.equal("Race 5 webhook storm: the other 19 end as duplicates", duplicates, 19);
  checks.expect(
    "Race 5 webhook storm: concurrent copies answer only 200 duplicate or 503 in_flight",
    firstOutcomes.every((outcome) =>
      ["200 processed", "200 duplicate", "503 in_flight"].includes(outcome),
    ),
    [...new Set(firstOutcomes)],
  );
  checks.equal("Race 5 webhook storm: one order row stored", orders.rows[0]?.n, 1);
  checks.equal("Race 5 webhook storm: one durable host_webhook_delivery row", ledgerRows, 1);
  return {
    firstWave: Object.fromEntries(
      [...new Set(firstOutcomes)].map((outcome) => [
        outcome,
        firstOutcomes.filter((entry) => entry === outcome).length,
      ]),
    ),
    retriedInFlight: retried.length,
    processed,
    duplicates,
  };
}

async function raceConfigApplyVersusDowngrade(
  environment: Environment,
  trials: number,
  http: HttpClient,
  checks: Checks,
) {
  const { owner } = environment.database;
  const deadlocksBefore = await owner.query<{ n: string }>(
    "select deadlocks::text as n from pg_stat_database where datname = current_database()",
  );
  const outcomes: string[] = [];
  const violations: string[] = [];
  for (let trial = 0; trial < trials; trial++) {
    const tenant = await createFixtureTenant(environment, "race-config", "scale");
    const config = {
      schema: "archway.reviews.config.v1",
      schema_version: "1",
      resources: {
        product_review_groups: [
          {
            group_key: "race-family",
            scope: "sku_family",
            title: "Race family",
            members: [{ product_id: "race-product", role: "primary" }],
          },
        ],
      },
    };
    const plan = await environment.deps.configV1.diffConfigV1(tenant.id, config, { actor: LEAD });
    const apply = (key: string) =>
      http.send(
        adminCall({
          secret: environment.secrets.adminHmac,
          method: "POST",
          path: "/v1/config/apply",
          tenantId: tenant.id,
          headers: { "idempotency-key": key },
          body: {
            config,
            prune: false,
            dry_run: false,
            expected_revision: plan.base_revision,
            plan_hash: plan.plan_hash,
          },
        }),
      );
    const downgrade = async () => {
      await sleep(trial % 3);
      await environment.deps.billing.recordSubscriptionUpdate(tenant.id, {
        planTier: "scale",
        status: "cancelled",
      });
      return "downgraded";
    };
    const [first, second, downgraded] = await Promise.allSettled([
      apply(`race-a-${randomUUID()}`),
      apply(`race-b-${randomUUID()}`),
      downgrade(),
    ]);
    const statuses = [settledStatus(first), settledStatus(second)];
    const groups = await owner.query<{ n: number }>(
      "select count(*)::int as n from product_review_group where tenant_id = $1",
      [tenant.id],
    );
    const subscription = await environment.deps.billing.getSubscription(tenant.id);
    const applied = statuses.filter((status) => status === 200).length;
    outcomes.push(`apply ${statuses.join("/")} groups ${groups.rows[0]?.n}`);
    if (statuses.some((status) => status === 0 || status >= 500)) {
      violations.push(`trial ${trial}: apply answered ${statuses.join("/")}`);
    }
    if (downgraded.status !== "fulfilled") violations.push(`trial ${trial}: downgrade rejected`);
    if (subscription.entitlements.active) violations.push(`trial ${trial}: plan still active`);
    if ((groups.rows[0]?.n ?? 0) !== (applied > 0 ? 1 : 0)) {
      violations.push(`trial ${trial}: ${applied} applied but ${groups.rows[0]?.n} groups stored`);
    }
  }
  const deadlocksAfter = await owner.query<{ n: string }>(
    "select deadlocks::text as n from pg_stat_database where datname = current_database()",
  );
  checks.equal(
    `Race 6 config apply vs billing downgrade: consistent and no 5xx in ${trials} trials`,
    violations,
    [],
  );
  checks.equal(
    "Race 6: zero PostgreSQL deadlocks recorded for the database",
    deadlocksAfter.rows[0]?.n,
    deadlocksBefore.rows[0]?.n,
  );
  return { trials, outcomes };
}

async function syndicationCrashRecovery(environment: Environment, checks: Checks) {
  const { deps, appPool, config } = environment;
  const tenant = await createFixtureTenant(environment, "crash-syndication", "scale");
  for (let i = 0; i < 3; i++) await publishReview(environment, tenant.id, `crash-syn-${i}`);
  const partners = ["walmart", "target", "bazaarvoice", "powerreviews"] as const;
  const deliveryIds: string[] = [];
  for (const partner of partners) {
    const target = await deps.retailSyndicationDelivery.upsertTarget(tenant.id, {
      partner,
      channel: "retail_syndication",
      transport: "https_push",
      endpointUrl: `https://${partner}.crash.loadtest.invalid/reviews`,
    });
    const queued = await deps.retailSyndicationDelivery.enqueueDelivery(tenant.id, target.id, {
      batchKey: "crash-batch-1",
    });
    deliveryIds.push(queued.deliveryId);
  }
  const clock = fixedOffsetClock();
  const acknowledged: string[] = [];
  let transportCalls = 0;
  let reportCrash: () => void = acknowledge;
  const crashed = new Promise<void>((resolve) => {
    reportCrash = resolve;
  });
  const service = (crashAfter: number) =>
    createRetailSyndicationDeliveryService({
      pool: appPool,
      clock,
      keyring: config.keyring,
      syndicationFeed: deps.syndicationFeed,
      getEntitlements: deps.getEntitlements,
      resolveHostIps: async () => [PUBLIC_PARTNER_IP],
      transportImpl: (request) => {
        transportCalls += 1;
        if (transportCalls > crashAfter) {
          reportCrash();
          return new Promise(() => {});
        }
        acknowledged.push(`${request.url.hostname} ${request.headers["x-archway-batch-key"]}`);
        return Promise.resolve({ status: 200 });
      },
    });
  const abandoned = service(1).dispatchDueDeliveries(tenant.id);
  void abandoned.catch(() => {});
  await Promise.race([crashed, sleep(5_000)]);
  const midCrash = await environment.database.owner.query<{ delivered: number; leased: number }>(
    `select
       (select count(*)::int from retail_syndication_delivery where tenant_id = $1 and status = 'delivered') as delivered,
       (select count(*)::int from retail_syndication_target where tenant_id = $1 and dispatch_lease_until > now()) as leased`,
    [tenant.id],
  );
  const beforeExpiry = await service(Number.MAX_SAFE_INTEGER).dispatchDueDeliveries(tenant.id);
  clock.advance(SYNDICATION_DISPATCH_LEASE_MS + 1_000);
  const recovery = service(Number.MAX_SAFE_INTEGER);
  const reports = [];
  for (let round = 0; round < 6; round++) {
    const report = await recovery.dispatchDueDeliveries(tenant.id);
    reports.push(report);
    if (report.claimed === 0) break;
  }
  const final = await environment.database.owner.query<{ status: string; attempts: number }>(
    "select status, attempts from retail_syndication_delivery where tenant_id = $1 and id = any($2::uuid[])",
    [tenant.id, deliveryIds],
  );
  const duplicates = acknowledged.length - new Set(acknowledged).size;
  checks.expect(
    "Crash recovery (syndication): the aborted worker left leased rows behind",
    (midCrash.rows[0]?.leased ?? 0) >= 1 && (midCrash.rows[0]?.delivered ?? 0) < partners.length,
    midCrash.rows[0],
  );
  checks.equal(
    "Crash recovery (syndication): a live lease blocks a second worker before expiry",
    acknowledged.length <= partners.length &&
      beforeExpiry.delivered + (midCrash.rows[0]?.delivered ?? 0) < partners.length,
    true,
  );
  checks.equal(
    "Crash recovery (syndication): 100% of deliveries complete after lease expiry",
    final.rows.map((row) => row.status).toSorted(),
    partners.map(() => "delivered"),
  );
  checks.equal("Crash recovery (syndication): 0 duplicate acknowledged deliveries", duplicates, 0);
  checks.equal(
    "Crash recovery (syndication): every partner acknowledged exactly once",
    acknowledged.length,
    partners.length,
  );
  return {
    partners: partners.length,
    midCrash: midCrash.rows[0],
    acknowledged,
    duplicates,
    reports,
  };
}

async function outboxCrashRecovery(environment: Environment, checks: Checks) {
  const { deps, appPool } = environment;
  const tenant = await createFixtureTenant(environment, "crash-outbox", "scale");
  const products = ["crash-product-a", "crash-product-b", "crash-product-c", "crash-product-d"];
  for (const [index, productId] of products.entries()) {
    await publishReview(environment, tenant.id, `crash-outbox-${index}`, { productId });
  }
  const openBefore = (await deps.core.outbox(tenant.id, { open: true })).length;
  const writes = new Map<string, number>();
  let attempts = 0;
  const adapters = {
    writeWidgetMetafield: acknowledge,
    purgeCdn: acknowledge,
    revalidateStorefront: acknowledge,
  };
  const crashing = createRatingSyncService({
    pool: appPool,
    clock: deps.clock,
    core: deps.core,
    ...adapters,
    writeHostMetafields: async ({ productId }) => {
      attempts += 1;
      if (attempts > 2) throw new Error("simulated worker abort");
      writes.set(productId, (writes.get(productId) ?? 0) + 1);
    },
  });
  const crashed = await crashing.drainOutbox(tenant.id).then(
    () => false,
    () => true,
  );
  const openAfterCrash = (await deps.core.outbox(tenant.id, { open: true })).length;
  const recovering = createRatingSyncService({
    pool: appPool,
    clock: deps.clock,
    core: deps.core,
    ...adapters,
    writeHostMetafields: async ({ productId }) => {
      writes.set(productId, (writes.get(productId) ?? 0) + 1);
    },
  });
  await recovering.drainOutbox(tenant.id);
  const again = await recovering.drainOutbox(tenant.id);
  const openAfterRecovery = (await deps.core.outbox(tenant.id, { open: true })).length;
  const duplicateWrites = [...writes.values()].filter((count) => count > 1).length;
  checks.expect(
    "Crash recovery (outbox): jobs were enqueued",
    openBefore >= products.length,
    `${openBefore} open jobs`,
  );
  checks.expect(
    "Crash recovery (outbox): the aborted drain left open jobs",
    crashed && openAfterCrash > 0 && openAfterCrash < openBefore,
    { crashed, openBefore, openAfterCrash },
  );
  checks.equal(
    "Crash recovery (outbox): 100% of jobs complete after recovery",
    openAfterRecovery,
    0,
  );
  checks.equal("Crash recovery (outbox): a further drain finds nothing", again, 0);
  checks.equal(
    "Crash recovery (outbox): every product written exactly once (0 duplicates)",
    { products: writes.size, duplicateWrites },
    { products: products.length, duplicateWrites: 0 },
  );
  return { openBefore, openAfterCrash, openAfterRecovery, writes: Object.fromEntries(writes) };
}

export async function runIsolationSuite(
  environment: Environment,
  dataset: Dataset,
  mode: Mode,
): Promise<SuiteResult> {
  const started = performance.now();
  const checks = new Checks();
  const shape = SHAPES[mode];
  const http = createHttpClient(environment.port, 48);
  const metrics: Record<string, unknown> = {};
  const run = async (name: string, work: () => Promise<unknown>) => {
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
  await run("rlsIsolation", () => rlsIsolationSweep(environment, dataset, shape, http, checks));
  await run("raceRedactVersusSubmit", () =>
    raceRedactVersusSubmit(environment, shape.redactTrials, http, checks),
  );
  await run("raceShopRedactVersusReinstall", () =>
    raceShopRedactVersusReinstall(environment, shape.raceTrials, http, checks),
  );
  await run("raceAffiliation", () =>
    raceAffiliation(environment, shape.redactTrials, http, checks),
  );
  await run("raceColdRenders", () =>
    raceColdRenders(environment, dataset, shape.raceTrials, http, checks),
  );
  await run("raceWebhookStorm", () => raceWebhookStorm(environment, http, checks));
  await run("raceConfigApplyVersusDowngrade", () =>
    raceConfigApplyVersusDowngrade(environment, shape.raceTrials, http, checks),
  );
  await run("syndicationCrashRecovery", () => syndicationCrashRecovery(environment, checks));
  await run("outboxCrashRecovery", () => outboxCrashRecovery(environment, checks));
  http.close();
  checks.equal(
    "Outbound guard: no non-loopback fetch attempted",
    environment.outbound.blockedFetches,
    [],
  );
  return {
    id: "isolation",
    title: "Suite 2: multi-tenant RLS isolation, two-connection races and crash recovery",
    checks: checks.list,
    durationMs: Math.round(performance.now() - started),
    metrics,
  };
}
