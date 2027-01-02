import { randomBytes, randomUUID } from "node:crypto";
import { CaptureMailProvider, type MailProviderSendPayload } from "@archwayai/sender-port";
import { expect, it } from "vitest";
import {
  renderReviewsWidgetSectionHtml,
  type ProductJsonLdDocument,
  type WidgetRatingSummary,
  type WidgetReviewItem,
} from "../../packages/reviews-widgets/src/index.ts";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import { renderStructuredIncentiveDisclosure } from "../../src/domain/incentive-disclosure.ts";
import { REVIEWS_PROFILE_SCHEMA_VERSION } from "../../src/domain/reviews-profile.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import { createMemoryCouponProvider } from "../../src/service/incentives.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { createTestDb, reviewsAppPool } from "../support/db.ts";
import { createQueryCounter } from "../support/query-counter.ts";
import { DAY, lead, TestClock } from "../support/world.ts";

const origin = "https://reviews.example.org";
const disclosure = renderStructuredIncentiveDisclosure({
  rewardType: "percentage_off",
  rewardValue: 10,
  requireMedia: false,
  presetId: "standard",
});
const mediaDisclosure = renderStructuredIncentiveDisclosure({
  rewardType: "percentage_off",
  rewardValue: 10,
  requireMedia: true,
  presetId: "media_required",
});
const program = {
  enabled: true,
  rewardType: "percentage_off",
  rewardValue: 10,
  codePrefix: "THANKS",
  expiresInDays: 30,
  requireMedia: false,
  disclosureText: disclosure,
} as const;
const products = [
  { productId: "mug", rating: 1, body: "The handle was loose. Batch sample A." },
  { productId: "kettle", rating: 5, body: "The lid stays closed. Batch sample B." },
];

type Review = (typeof products)[number] & { reviewId: string; revision: number };

type Host = "shopify" | "commerce";

class Mailbox extends CaptureMailProvider {
  readonly messages: MailProviderSendPayload[] = [];
  override async sendRaw(payload: MailProviderSendPayload) {
    this.messages.push(payload);
    return super.sendRaw(payload);
  }
}

async function setup(host: Host, counter: ReturnType<typeof createQueryCounter>) {
  const clock = new TestClock();
  const mailProvider = new Mailbox();
  const couponProvider = createMemoryCouponProvider();
  const deps = composeReviewsApp(
    counter.pool,
    parseRuntimeConfig({
      DATABASE_URL: "postgresql://localhost/reviews",
      APP_BASE_URL: origin,
      KEYRING_JSON: JSON.stringify({ k1: randomBytes(32).toString("base64") }),
      KEYRING_PRIMARY_KEY_ID: "k1",
      CHECKOUT_SIGNING_SECRET: randomBytes(32).toString("base64"),
      SENDER_HMAC_SECRET: randomBytes(32).toString("base64"),
      BILLING_MODE: "shopify",
    }),
    clock,
    { mailProvider, couponProvider },
  );
  const { core } = deps;
  const handle = createReviewsAppHandler(deps);

  const shopKey = host + ".example.com";
  const storefront = "https://" + shopKey;
  const { id, publicKey } = await core.createTenant({ host, shopKey });
  await deps.billing.recordSubscriptionUpdate(id, { planTier: "growth", status: "active" });
  const profile = {
    schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
    host: { kind: host, storefrontBaseUrl: storefront },
    requestPolicy: {
      enabled: true,
      delayBasis: "delivered",
      delayDays: 2,
      fallbackDays: 14,
      reminders: 2,
      reminderDelayDays: 3,
      dedupWindowDays: 7,
      maxProductsPerRequest: 2,
      consentMode: "subscribed_only",
      senderName: "Fixture Store",
      senderDomain: "mail.example.com",
      postalAddress: "1 Example Street",
      senderAdapter: "capture",
    },
  };
  await core.applyProfile(id, profile, await core.planProfile(id, profile), lead);
  await deps.incentives.upsertProgram(id, program, lead);
  const feed = await deps.feed.rotateToken(id);
  const order = {
    customerId: "buyer",
    orderId: "order",
    email: "buyer@example.com",
    displayName: "Sample Buyer",
    hasMarketingConsent: true,
    isTestOrder: false,
    items: products.map(({ productId }) => ({
      productId,
      lineItemId: "line-" + productId,
      title: productId,
      imageUrl: null,
    })),
  };

  return {
    clock,
    mailProvider,
    couponProvider,
    core,
    requests: deps.requests,
    incentives: deps.incentives,
    billing: deps.billing,
    incentiveAutomation: deps.incentiveAutomation,
    handle,
    id,
    publicKey,
    storefront,
    feed,
    order,
  };
}

function expectStorefront(
  review: Review,
  show: boolean,
  items: WidgetReviewItem[],
  html: string,
  xml: string,
  entries: readonly string[],
) {
  const { productId, reviewId, rating, body } = review;
  const count = show ? 1 : 0;
  expect(html).toContain('data-count="' + count + '"');
  const scripts = [...html.matchAll(/<script type="application\/ld\+json">(.+?)<\/script>/g)];
  expect(scripts).toHaveLength(1);
  const product = JSON.parse(scripts[0]![1]!) as ProductJsonLdDocument;
  expect(product.review ?? []).toHaveLength(count);
  if (!show) {
    expect(product.aggregateRating).toBeUndefined();
    expect(html).not.toContain(body);
    expect(xml).not.toContain(reviewId);
    expect(xml).not.toContain(body);
    return;
  }
  expect(items[0]).toMatchObject({
    id: reviewId,
    productId,
    rating,
    body,
    verifiedBuyer: true,
    incentiveDisclosed: true,
  });
  expect(html).toContain('data-rating="' + rating.toFixed(1) + '"');
  expect(html).toContain('id="review-' + reviewId + '"');
  expect(html).toContain('class="archway-badge-incentive"');
  expect(product.review![0]!.reviewBody).toContain("[Incentivized review]");
  expect(html).toContain('class="archway-badge-verified"');
  expect(html).toContain("<p>" + body + "</p>");
  expect(product.aggregateRating).toMatchObject({
    ratingCount: 1,
    ratingValue: rating.toFixed(1),
  });
  expect(product.review![0]!.reviewBody).toContain(body);
  expect(product.review![0]!.reviewRating.ratingValue).toBe(rating);
  const entry = entries.find((e) => e.includes("<review_id>" + reviewId + "</review_id>"));
  expect(entry).toContain("/products/" + productId + "#review-" + reviewId);
  expect(entry).toContain('<overall min="1" max="5">' + rating + "</overall>");
  expect(entry).toContain(body);
  expect(entry).toContain("<is_verified_purchase>true</is_verified_purchase>");
  expect(entry).toContain("<is_incentivized_review>true</is_incentivized_review>");
}

async function benchmarkPages(
  host: Host,
  reviews: readonly Review[],
  renderPage: (id: string) => Promise<{ html: string }>,
  counter: ReturnType<typeof createQueryCounter>,
) {
  const benchStart = performance.now();
  const sqlBefore = counter.sqlCount();

  const samples: number[] = [];
  const cpu = process.cpuUsage();
  for (let i = 0; i < 100; i++) {
    const review = reviews[i % reviews.length]!;
    const tick = performance.now();
    const { html } = await renderPage(review.productId);
    samples.push(performance.now() - tick);
    expect(html).toContain('id="review-' + review.reviewId + '"');
  }
  const { user, system } = process.cpuUsage(cpu);
  const times = samples.toSorted((a, b) => a - b);
  console.info(
    JSON.stringify({
      host,
      samples: times.length,
      pageSql: counter.sqlCount() - sqlBefore,
      p50Ms: times[49],
      p95Ms: times[94],
      p99Ms: times[98],
      maxMs: times.at(-1),
      nodeCpuMs: (user + system) / 1000,
      rssBytes: process.memoryUsage().rss,
    }),
  );
  const benchMs = performance.now() - benchStart;
  const benchSql = counter.sqlCount() - sqlBefore;

  return { ms: benchMs, sql: benchSql };
}

it.each(["shopify", "commerce"] as const)(
  "reconciles one delivered order through two verified submissions, one reward and withdrawals on %s",
  async (host) => {
    const db = await createTestDb();
    let role;
    try {
      role = await reviewsAppPool(db.pool, 4);
      const identity = await role.query(
        "select rolname, rolbypassrls, rolsuper from pg_roles where rolname = current_user",
      );
      expect(identity.rows).toEqual([
        { rolname: "reviews_app", rolbypassrls: false, rolsuper: false },
      ]);
      const counter = createQueryCounter(role);
      const {
        clock,
        mailProvider,
        couponProvider,
        core,
        requests,
        incentives,
        incentiveAutomation,
        handle,
        id,
        publicKey,
        storefront,
        feed,
        order,
      } = await setup(host, counter);
      const get = (path: string) => handle(new Request(origin + path));
      const start = performance.now();
      counter.reset();
      await requests.recordOrderCreated(id, order);
      await requests.handleFulfillmentDelivered(id, order.orderId);
      await requests.handleFulfillmentDelivered(id, order.orderId);
      await requests.processDueJobs("early");
      expect(mailProvider.messages).toHaveLength(0);
      clock.advance(2 * DAY);
      await requests.processDueJobs("due");
      await requests.processDueJobs("replay");
      expect(mailProvider.messages).toHaveLength(1);
      const invitation = mailProvider.messages[0]!;
      expect(invitation.toEmail).toBe(order.email);
      const path = /\/v1\/collect\/[^"?]+/.exec(invitation.html)?.[0];
      expect(path).toBeTruthy();
      const form = await get(path!);
      expect(form.status).toBe(200);
      expect(await form.json()).toMatchObject({
        items: products.map(({ productId }) => ({ productId })),
        incentiveDisclosure: disclosure,
      });
      const reviews: Review[] = [];
      for (const product of products) {
        const headers = { "content-type": "application/json", "idempotency-key": randomUUID() };
        const submit = () =>
          handle(
            new Request(origin + path + "/submit", {
              method: "POST",
              headers,
              body: JSON.stringify(product),
            }),
          );
        const sqlBeforeSubmit = counter.sqlCount();
        const submitStart = performance.now();
        const response = await submit();
        if (process.env.REVIEWS_JOURNEY_BENCH === "1") {
          console.info(
            JSON.stringify({
              host,
              submitMs: performance.now() - submitStart,
              submitSql: counter.sqlCount() - sqlBeforeSubmit,
            }),
          );
        }
        expect(response.status).toBe(201);
        const result = (await response.json()) as { reviewId: string; revision: number };
        expect(result.revision).toBe(1);
        expect((await submit()).status).toBe(409);
        const receipt = await handle(
          new Request(origin + path + "/receipt?productId=" + product.productId, { headers }),
        );
        expect(receipt.status).toBe(200);
        expect(await receipt.json()).toEqual({ confirmed: true });
        reviews.push({ ...product, ...result });
      }
      expect(new Set(reviews.map((r) => r.reviewId)).size).toBe(2);

      async function renderPage(productId: string) {
        const page = await get("/v1/" + publicKey + "/products/" + productId + "/reviews");
        expect(page.status).toBe(200);
        const { summary, reviews: items } = (await page.json()) as {
          summary: WidgetRatingSummary;
          reviews: WidgetReviewItem[];
        };
        const html = renderReviewsWidgetSectionHtml({
          subjectKind: "product",
          summary,
          reviews: items,
          jsonLd: {
            productId,
            productName: productId,
            productUrl: storefront + "/products/" + productId,
          },
        });
        return { summary, items, html };
      }

      async function reconcile(visible: ReadonlySet<string>) {
        const response = await get("/v1/feeds/google/" + feed.token);
        expect(response.status).toBe(200);
        const xml = await response.text();
        const entries = xml.match(/<review>.*?<\/review>/gs) ?? [];
        expect(entries).toHaveLength(visible.size);
        for (const review of reviews) {
          const { productId, reviewId, rating } = review;
          const show = visible.has(productId);
          const count = show ? 1 : 0;
          const { summary, items, html } = await renderPage(productId);
          expect(summary.count).toBe(count);
          expect(summary.average).toBe(show ? rating : null);
          expect(items).toHaveLength(count);
          const byId = await get("/v1/" + publicKey + "/reviews/" + reviewId);
          expect(byId.status).toBe(show ? 200 : 404);
          if (show) {
            expect(await byId.json()).toMatchObject({
              review: {
                id: reviewId,
                productId,
                rating,
                body: review.body,
                verifiedBuyer: true,
                incentiveDisclosed: true,
                incentiveDisclosure: "Incentivized review",
              },
            });
          }
          expectStorefront(review, show, items, html, xml, entries);
        }
      }

      const visible = new Set<string>();
      await reconcile(visible);
      for (const { reviewId, revision, productId } of reviews) {
        await core.decide(
          id,
          reviewId,
          { action: "publish", revision },
          lead,
          "approve-" + productId,
        );
        visible.add(productId);
      }
      expect(couponProvider.issued).toHaveLength(0);
      await reconcile(visible);
      await incentiveAutomation.processDueJobs("due");
      expect(couponProvider.issued).toHaveLength(1);
      await reconcile(visible);

      const bench =
        process.env.REVIEWS_JOURNEY_BENCH === "1"
          ? await benchmarkPages(host, reviews, renderPage, counter)
          : null;

      // Withdraw by product, regardless of stars. Preserve the review and award trail.
      for (const { reviewId, revision, productId, body } of reviews) {
        await core.decide(
          id,
          reviewId,
          {
            action: "unpublish",
            revision,
            reason: "confidential",
            evidence: { kind: "span", quote: body },
          },
          lead,
          "withdraw-" + productId,
        );
        visible.delete(productId);
        await reconcile(visible);
      }

      clock.advance(10 * DAY);
      await requests.processDueJobs("reminders");
      for (const review of reviews)
        await incentiveAutomation.enqueue(id, review.reviewId, "submitted");
      await incentiveAutomation.processDueJobs("replay");
      expect(mailProvider.messages).toHaveLength(2);
      expect(couponProvider.revoked).toHaveLength(0);
      const submitted = await withTenantTransaction(role, id, (tx) =>
        tx.query(
          "select state from request where tenant_id=$1 and order_id=$2 and sent_at is not null and submitted_at is not null",
          [id, order.orderId],
        ),
      );
      expect(submitted.rows).toEqual([{ state: "submitted" }]);
      expect(couponProvider.issued).toHaveLength(1);
      const { rows } = await withTenantTransaction(role, id, (tx) =>
        tx.query<{ review_id: string; coupon_code: string; emailed_at: Date }>(
          "select review_id,coupon_code,emailed_at from incentive_issuance where tenant_id=$1 and state='issued'",
          [id],
        ),
      );
      expect(rows).toHaveLength(1);
      expect(reviews.map((r) => r.reviewId)).toContain(rows[0]!.review_id);
      const other = reviews.find((review) => review.reviewId !== rows[0]!.review_id)!;
      expect(await incentives.issueForReview(id, other.reviewId)).toEqual({
        issued: false,
        reason: "order_already_rewarded",
      });
      expect(couponProvider.issued).toHaveLength(1);
      for (const row of rows) {
        expect(row.emailed_at).toBeInstanceOf(Date);
        expect(couponProvider.issued).toContainEqual(
          expect.objectContaining({
            code: row.coupon_code,
            rewardType: "percentage_off",
            rewardValue: 10,
          }),
        );
        expect(
          mailProvider.messages.filter(
            (m) => m.toEmail === order.email && m.text.includes(row.coupon_code),
          ),
        ).toHaveLength(1);
      }
      if (bench) {
        console.info(
          JSON.stringify({
            host,
            journeySql: counter.sqlCount() - bench.sql,
            journeyMs: performance.now() - start - bench.ms,
          }),
        );
      }
    } finally {
      await role?.end();
      await db.drop();
    }
  },
);

for (const host of ["shopify", "commerce"] as const) {
  it.each(["disabled", "unoffered"] as const)(
    `${host} only advertises the remaining product's offer after a blocked submission (%s)`,
    async (scenario) => {
      const db = await createTestDb();
      let role;
      try {
        role = await reviewsAppPool(db.pool, 2);
        const counter = createQueryCounter(role);
        const { clock, mailProvider, requests, incentives, handle, id, order } = await setup(
          host,
          counter,
        );
        const change = (enabled: boolean) =>
          incentives.upsertProgram(
            id,
            { ...program, enabled, requireMedia: true, disclosureText: mediaDisclosure },
            lead,
          );
        const link = (index: number) =>
          origin + /\/v1\/collect\/[^"?]+/.exec(mailProvider.messages[index]!.html)![0];
        const submit = (url: string, product: number) =>
          handle(
            new Request(url + "/submit", {
              method: "POST",
              headers: { "content-type": "application/json", "idempotency-key": randomUUID() },
              body: JSON.stringify(products[product]),
            }),
          );
        await change(scenario === "disabled");
        await requests.recordOrderCreated(id, order);
        await requests.handleFulfillmentDelivered(id, order.orderId);
        clock.advance(2 * DAY);
        await requests.processDueJobs("invite");
        const first = link(0);
        if (scenario === "unoffered") {
          await change(true);
          clock.advance(3 * DAY);
          await requests.processDueJobs("reminder");
        }
        const offered = scenario === "disabled" ? first : link(1);
        const get = (product: string, accept = "application/json") =>
          handle(new Request(offered + "?productId=" + product, { headers: { accept } }));
        expect(await (await get("mug")).json()).toMatchObject({
          incentiveDisclosure: mediaDisclosure,
          incentiveRequiresMedia: true,
        });
        if (scenario === "disabled") await change(false);
        const blocked = await submit(first, 0);
        expect(blocked.status).toBe(201);
        if (scenario === "disabled") await change(true);
        const selected = await (await get("mug")).json();
        expect(selected).toMatchObject({
          incentiveDisclosure: null,
          incentiveRequiresMedia: false,
          items: [
            { productId: "mug", incentiveEligible: false },
            { productId: "kettle", incentiveEligible: true },
          ],
        });
        expect(JSON.stringify(selected)).not.toContain("offerRef");
        expect(await (await get("kettle")).json()).toMatchObject({
          incentiveDisclosure: mediaDisclosure,
          incentiveRequiresMedia: true,
        });
        for (const item of ["mug", "kettle"]) {
          const page = await get(item, "text/html");
          expect(page.headers.get("cache-control")).toBe("no-store");
          const html = await page.text();
          expect(html).toContain(mediaDisclosure);
          expect(/<aside class="reward"[^>]* hidden>/.test(html)).toBe(item === "mug");
        }
        expect(await blocked.json()).toMatchObject({ incentiveStatus: "unavailable" });
        const edit = await submit(offered, 0);
        expect(await edit.json()).toMatchObject({ created: false, incentiveStatus: "reviewed" });
        const second = await submit(offered, 1);
        expect(await second.json()).toMatchObject({ created: true, incentiveStatus: "offered" });
      } finally {
        await role?.end();
        await db.drop();
      }
    },
  );
}

for (const host of ["shopify", "commerce"] as const) {
  it.each([
    "unoffered",
    "disabled",
    "changed",
    "late",
    "cancelled",
    "unsubscribed",
    "downgraded",
    "changed-during-issue",
    "downgraded-during-issue",
    "cancelled-during-issue",
  ] as const)(
    `${host} honors the emailed disclosure without silently changing the award (%s)`,
    async (scenario) => {
      const db = await createTestDb();
      let role;
      try {
        role = await reviewsAppPool(db.pool, 2);
        const counter = createQueryCounter(role);
        const {
          clock,
          mailProvider,
          couponProvider,
          core,
          requests,
          incentives,
          incentiveAutomation,
          billing,
          handle,
          id,
          publicKey,
          order,
        } = await setup(host, counter);
        const change = (enabled: boolean, rewardValue = 10) =>
          incentives.upsertProgram(
            id,
            {
              ...program,
              enabled,
              rewardValue,
              disclosureText: renderStructuredIncentiveDisclosure({
                ...program,
                rewardValue,
                presetId: "standard",
              }),
            },
            lead,
          );
        const offered = scenario !== "unoffered";
        if (!offered) await change(false);
        await requests.recordOrderCreated(id, order);
        await requests.handleFulfillmentDelivered(id, order.orderId);
        clock.advance(2 * DAY);
        await requests.processDueJobs("invite");
        const invitation = mailProvider.messages[0]!;
        expect(invitation.text.includes(disclosure)).toBe(offered);
        const path = /\/v1\/collect\/[^"?]+/.exec(invitation.html)![0];
        const claims = JSON.parse(
          Buffer.from(path.split("/").at(-1)!.split(".")[0]!, "base64url").toString("utf8"),
        );
        if (offered)
          expect(claims.offer).toEqual({
            kind: "coupon",
            ref: expect.stringMatching(/^[a-zA-Z0-9_-]{43}$/),
          });
        else expect(claims.offer).toBeNull();
        const form = async () => (await handle(new Request(origin + path))).json();
        expect(await form()).toMatchObject({ incentiveDisclosure: offered ? disclosure : null });
        if (!offered) await change(true);
        if (scenario === "disabled") await change(false);
        if (scenario === "changed") await change(true, 25);
        if (scenario === "downgraded")
          await billing.recordSubscriptionUpdate(id, { planTier: "free", status: "active" });
        if (["unoffered", "changed", "disabled", "downgraded"].includes(scenario)) {
          expect(await form()).toMatchObject({
            incentiveDisclosure: null,
            incentiveRequiresMedia: false,
          });
        }
        const submit = await handle(
          new Request(origin + path + "/submit", {
            method: "POST",
            headers: { "content-type": "application/json", "idempotency-key": randomUUID() },
            body: JSON.stringify(products[0]),
          }),
        );
        expect(submit.status).toBe(201);
        const { reviewId, revision } = (await submit.json()) as {
          reviewId: string;
          revision: number;
        };
        await core.decide(id, reviewId, { action: "publish", revision }, lead, "approve");
        const visible = async () =>
          (await handle(new Request(origin + "/v1/" + publicKey + "/reviews/" + reviewId))).json();
        async function checkDisclosure() {
          const response = await visible();
          expect(response).toMatchObject({ review: { incentiveDisclosed: offered } });
          if (offered)
            expect(response).toHaveProperty("review.incentiveDisclosure", "Incentivized review");
          else expect(response).not.toHaveProperty("review.incentiveDisclosure");
        }
        await checkDisclosure();
        if (scenario === "disabled" || scenario === "changed") await change(true);
        if (scenario === "late") await change(true, 20);
        const inFlight = scenario.endsWith("-during-issue");
        if (inFlight) {
          const send = couponProvider.createSingleUseCoupon;
          couponProvider.createSingleUseCoupon = async (input) => {
            const result = await send(input);
            if (scenario === "changed-during-issue") await change(true, 30);
            if (scenario === "cancelled-during-issue")
              await requests.handleOrderCancelled(id, order.orderId);
            if (scenario === "downgraded-during-issue")
              await billing.recordSubscriptionUpdate(id, { planTier: "free", status: "active" });
            return result;
          };
        }
        if (scenario === "cancelled") await requests.handleOrderCancelled(id, order.orderId);
        if (scenario === "unsubscribed")
          await requests.sender.recordSuppression({
            workspaceId: id,
            email: order.email,
            reason: "unsubscribe",
            source: "test",
            occurredAt: clock.now().toISOString(),
          });
        await incentiveAutomation.processDueJobs("due");
        await incentiveAutomation.enqueue(id, reviewId, "submitted");
        await incentiveAutomation.processDueJobs("repeat");
        expect(couponProvider.issued).toHaveLength(scenario === "unsubscribed" || inFlight ? 1 : 0);
        if (["changed", "unoffered", "disabled", "late", "cancelled"].includes(scenario)) {
          expect(await incentives.issueForReview(id, reviewId)).toEqual({
            issued: false,
            reason: scenario === "cancelled" ? "order_inactive" : "offer_changed",
          });
        }
        expect(mailProvider.messages).toHaveLength(1);
        await checkDisclosure();
      } finally {
        await role?.end();
        await db.drop();
      }
    },
  );
}
