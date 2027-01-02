import { createHash, randomUUID } from "node:crypto";
import { CaptureMailProvider } from "@archwayai/sender-port";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createCollectionHandler } from "../../src/api/collection.ts";
import { resolveEntitlements, type TenantEntitlements } from "../../src/domain/billing.ts";
import { renderStructuredIncentiveDisclosure } from "../../src/domain/incentive-disclosure.ts";
import { DEFAULT_EMAIL_TEMPLATE } from "../../src/domain/email-template.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { MAX_IMAGES_PER_REVIEW, MAX_IMAGE_BYTES } from "../../src/domain/media-upload.ts";
import { REVIEWS_PROFILE_SCHEMA_VERSION } from "../../src/domain/reviews-profile.ts";
import {
  createCollectionService,
  type CollectionFormView,
  type CollectionService,
} from "../../src/service/collection.ts";
import {
  createIncentiveService,
  createMemoryCouponProvider,
} from "../../src/service/incentives.ts";
import { createRequestService } from "../../src/service/requests.ts";
import { createReviewCore } from "../../src/service/review-core.ts";
import { reviewsAppPool } from "../support/db.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { createWorld, DAY, lead, type World } from "../support/world.ts";

const APP = "https://reviews.example.com";
const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
const HOSTILE = `"><img src=x onerror=alert(1)>`;
const DISCLOSURE = renderStructuredIncentiveDisclosure({
  rewardType: "percentage_off",
  rewardValue: 10,
  requireMedia: true,
  presetId: "media_required",
});

class HtmlCaptureMailProvider extends CaptureMailProvider {
  readonly htmls: string[] = [];
  override async sendRaw(payload: Parameters<CaptureMailProvider["sendRaw"]>[0]) {
    this.htmls.push(payload.html);
    return super.sendRaw(payload);
  }
}

const program = {
  enabled: true,
  rewardType: "percentage_off",
  rewardValue: 10,
  currencyCode: null,
  minOrderCents: null,
  codePrefix: "THANKS",
  expiresInDays: 30,
  requireMedia: true,
  disclosureText: DISCLOSURE,
} as const;

const emailTemplate = {
  subjectTemplate: "Your {{storeName}} order: how did it go?",
  heading: "Tell us about your order",
  logoUrl: "https://cdn.example.com/logo.png",
  accentColor: "#0F766E",
};

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("base64");

/** Every inline `<script>` and `<style>` body is allowed by hash, and nothing else is. */
function expectHashOnlyCsp(html: string, csp: string) {
  const bodies = [...html.matchAll(/<(script|style)>([\s\S]*?)<\/\1>/g)];
  expect(bodies.length).toBeGreaterThan(0);
  for (const [, , body] of bodies) expect(csp).toContain(`'sha256-${sha256(body!)}'`);
  expect(csp).not.toContain("unsafe-");
  // Attribute names only: quoted values are blanked so escaped text cannot match.
  for (const [tag] of html.matchAll(/<[a-z][^>]*>/gi)) {
    const names = tag.replace(/"[^"]*"/g, '""');
    expect(names).not.toMatch(/\sstyle=/i);
    expect(names).not.toMatch(/\son[a-z]+=/i);
  }
}

function checkedValue(html: string, name: string): string | null {
  for (const [tag] of html.matchAll(/<input[^>]*>/g)) {
    if (tag.includes(`name="${name}"`) && /\schecked(?=[\s>])/.test(tag)) {
      return /value="([^"]*)"/.exec(tag)?.[1] ?? null;
    }
  }
  return null;
}

function htmlGet(url: string): Request {
  return new Request(url, { headers: { accept: "text/html,application/xhtml+xml" } });
}

/** Three items: one with a hostile title, one with an https image, one excluded by the policy. */
async function seedOrder(
  requests: ReturnType<typeof createRequestService>,
  tenantId: string,
  orderId: string,
): Promise<string> {
  await requests.recordOrderCreated(tenantId, {
    orderId,
    customerId: `cust-${orderId}`,
    email: `${orderId}@example.com`,
    displayName: "Pat",
    hasMarketingConsent: true,
    isTestOrder: false,
    items: [
      {
        lineItemId: "li-1",
        productId: "prod-mug",
        title: `Mug ${HOSTILE}`,
        imageUrl: "http://cdn.example.com/insecure.jpg",
      },
      {
        lineItemId: "li-2",
        productId: "prod-kettle",
        title: "Tea Kettle",
        imageUrl: "https://cdn.example.com/kettle.jpg",
      },
      {
        lineItemId: "li-3",
        productId: "prod-excluded",
        title: "Gift Card",
        imageUrl: null,
      },
    ],
  });
  await requests.handleFulfillmentDelivered(tenantId, orderId);
  return requests.mintLinkForOrder(tenantId, orderId)!;
}

describe("branded request email, hosted review page and unsubscribe page", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  async function applyPolicy(tenantId: string) {
    const proposal = {
      schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
      requestPolicy: {
        enabled: true,
        delayBasis: "delivered",
        delayDays: 7,
        fallbackDays: 14,
        reminders: 0,
        consentMode: "subscribed_only",
        excludedProductIds: ["prod-excluded"],
        senderName: "Test Store",
        senderDomain: "mail.test-store.example.com",
        postalAddress: "100 Main St, Austin, TX 78701",
        senderAdapter: "capture",
        emailTemplate,
      },
    };
    const plan = await w.core.planProfile(tenantId, proposal);
    await w.core.applyProfile(tenantId, proposal, plan, lead);
  }

  async function enableIncentive(tenantId: string, overrides: { readonly enabled?: boolean } = {}) {
    const incentives = createIncentiveService({
      pool: w.pool,
      clock: w.clock,
      couponProvider: createMemoryCouponProvider(),
    });
    await incentives.upsertProgram(tenantId, { ...program, ...overrides }, lead);
  }

  function services(capture = new HtmlCaptureMailProvider(), entitlements?: TenantEntitlements) {
    const requests = createRequestService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      mailProvider: capture,
      senderHmacSecret: "sender-secret-hosted-form-32byte",
      appBaseUrl: APP,
      ...(entitlements ? { getEntitlements: async () => entitlements } : {}),
    });
    const collection = createCollectionService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      ...(entitlements ? { getEntitlements: async () => entitlements } : {}),
    });
    const handler = createCollectionHandler({ collection, requests });
    return { capture, requests, collection, handler };
  }

  async function sendEmail(tenantId: string, orderId: string) {
    const s = services();
    await seedOrder(s.requests, tenantId, orderId);
    w.clock.advance(7 * DAY);
    await s.requests.processDueJobs(`w-${orderId}`);
    // The runner also drains due jobs that earlier tests left for other tenants.
    const index = s.capture.sent.findIndex((m) => m.toEmail === `${orderId}@example.com`);
    expect(index).toBeGreaterThanOrEqual(0);
    return { ...s, message: s.capture.sent[index]!, html: s.capture.htmls[index]! };
  }

  it("sends the profile's branded email with equal star links, disclosure and unsubscribe page", async () => {
    const { id: tenantId } = await w.tenant();
    await applyPolicy(tenantId);
    await enableIncentive(tenantId);
    const { message, html } = await sendEmail(tenantId, "ord-email");

    // Beside a reward only vetted copy is sent (R43); the profile's branding is kept.
    expect(message.subject).toBe("How was your order from Test Store?");
    expect(html).not.toContain("Tell us about your order");
    expect(html).toContain(DEFAULT_EMAIL_TEMPLATE.heading);
    expect(html).toContain('src="https://cdn.example.com/logo.png"');
    expect(html).toContain("#0F766E");
    expect(html).toContain("Tea Kettle");
    expect(html).toContain("Mug &quot;&gt;&lt;img src=x onerror=alert(1)&gt;");
    expect(html).not.toContain("<img src=x");
    // Excluded products are not offered.
    expect(html).not.toContain("Gift Card");

    for (const productId of ["prod-mug", "prod-kettle"]) {
      const links = [
        ...html.matchAll(new RegExp(`href="([^"]*productId=${productId}&amp;rating=(\\d))"`, "g")),
      ];
      expect(links.map((m) => Number(m[2]))).toEqual([1, 2, 3, 4, 5]);
      expect(new Set(links.map((m) => m[1]!.replace(/rating=\d$/, ""))).size).toBe(1);
      expect(links[0]![1]).toContain(`${APP}/v1/collect/`);
    }

    expect(html).toContain(DISCLOSURE);
    expect(html).toMatch(
      new RegExp(`href="${APP.replaceAll(".", "\\.")}/v1/unsubscribe/one-click\\?token=[^"]+"`),
    );
  });

  it("leaves the disclosure out when the incentive program is off or not in the plan", async () => {
    const { id: off } = await w.tenant();
    await applyPolicy(off);
    await enableIncentive(off, { enabled: false });
    const unrewarded = await sendEmail(off, "ord-off");
    expect(unrewarded.html).not.toContain(DISCLOSURE);
    expect(unrewarded.message.subject).toBe("Your Test Store order: how did it go?");
    expect(unrewarded.html).toContain("Tell us about your order");

    const { id: lapsed } = await w.tenant();
    await applyPolicy(lapsed);
    await enableIncentive(lapsed);
    const s = services(
      new HtmlCaptureMailProvider(),
      resolveEntitlements({ planTier: "growth", status: "cancelled" }),
    );
    const token = await seedOrder(s.requests, lapsed, "ord-lapsed");
    const view = (await (await s.handler(new Request(`${APP}/v1/collect/${token}`))).json()) as {
      incentiveDisclosure: unknown;
    };
    expect(view.incentiveDisclosure).toBeNull();
  });

  it.each(["unchanged", "changed", "disabled"] as const)(
    "reports live media terms on a new submission through a link without an offer claim (%s)",
    async (scenario) => {
      const { id } = await w.tenant();
      await applyPolicy(id);
      await enableIncentive(id);
      const { requests, handler } = services(
        undefined,
        resolveEntitlements({ planTier: "growth", status: "active" }),
      );
      const token = await seedOrder(requests, id, "media-" + scenario);
      expect(
        JSON.parse(Buffer.from(token.split(".")[0]!, "base64url").toString()),
      ).not.toHaveProperty("offer");
      const url = APP + "/v1/collect/" + token;
      const html = await (await handler(htmlGet(url))).text();
      expect(html).toContain(DISCLOSURE);
      expect(html).toContain('id="reward-media-note"');
      const version = /data-incentive-version="([^"]+)"/.exec(html)?.[1];
      if (scenario === "changed")
        await createIncentiveService({ pool: w.pool, clock: w.clock }).upsertProgram(
          id,
          {
            ...program,
            rewardValue: 20,
            disclosureText: renderStructuredIncentiveDisclosure({
              ...program,
              rewardValue: 20,
              presetId: "media_required",
            }),
          },
          lead,
        );
      if (scenario === "disabled") await enableIncentive(id, { enabled: false });
      const submit = () =>
        handler(
          new Request(url + "/submit", {
            method: "POST",
            headers: { "content-type": "application/json", "idempotency-key": randomUUID() },
            body: JSON.stringify({ productId: "prod-mug", body: "The handle chipped.", rating: 1 }),
          }),
        );
      const submitted = await submit();
      expect(submitted.status).toBe(201);
      const receipt = await submitted.json();
      expect(receipt).toMatchObject({
        created: true,
        incentiveStatus: scenario === "disabled" ? "unavailable" : "offered",
      });
      expect(version).toMatch(/^[a-zA-Z0-9_-]{43}$/);
      if (scenario === "unchanged") expect(receipt).toHaveProperty("incentiveVersion", version);
      else if (scenario === "changed") {
        expect(receipt).toHaveProperty("incentiveVersion", expect.any(String));
        expect(receipt).not.toHaveProperty("incentiveVersion", version);
      } else expect(receipt).not.toHaveProperty("incentiveVersion");
      expect(await (await submit()).json()).toMatchObject({
        created: false,
        incentiveStatus: scenario === "disabled" ? "unavailable" : "reviewed",
      });
    },
  );

  it.each(["absent", "disabled", "lapsed", "points"] as const)(
    "captures only the entitled offer on the first signed submission (%s)",
    async (state) => {
      const { id, publicKey } = await w.tenant();
      await applyPolicy(id);
      const { collection, requests } = services(
        new HtmlCaptureMailProvider(),
        resolveEntitlements({
          planTier: "growth",
          status: state === "lapsed" ? "cancelled" : "active",
        }),
      );
      if (state === "points") {
        await createIncentiveService({ pool: w.pool, clock: w.clock }).upsertProgram(
          id,
          {
            ...program,
            rewardType: "loyalty_points",
            disclosureText: renderStructuredIncentiveDisclosure({
              ...program,
              rewardType: "loyalty_points",
              presetId: "media_required",
            }),
          },
          lead,
        );
      } else if (state !== "absent") {
        await enableIncentive(id, { enabled: state !== "disabled" });
      }
      const token = await seedOrder(requests, id, "offer-" + state);
      const input = { productId: "prod-mug", rating: 2, body: "The handle is narrow." };
      const onsite = await collection.submitOnsite(publicKey, input);
      const { reviewId, incentiveVersion } = await collection.submitByToken(token, input);
      const stored = async (key: string) =>
        withTenantTransaction(
          w.pool,
          id,
          async (db) =>
            (
              await db.query<{ incentive: unknown }>(
                "select incentive from review where tenant_id=$1 and id=$2",
                [id, key],
              )
            ).rows[0]!.incentive,
        );
      const none = { kind: "none", disclosed: false };
      if (state === "points") expect(incentiveVersion).toMatch(/^[a-zA-Z0-9_-]{43}$/);
      const expected =
        state === "points"
          ? { kind: "points", disclosed: true, offerRef: incentiveVersion }
          : { ...none, awardBlocked: true };
      expect(await stored(onsite.reviewId)).toEqual(none);
      expect(await stored(reviewId)).toEqual(expected);
      // A later program change cannot rewrite the original offer on edit.
      await enableIncentive(id, { enabled: state !== "points" });
      const edited = await collection.submitByToken(token, {
        ...input,
        body: "The handle is narrow but fits.",
      });
      expect(edited).toMatchObject({ reviewId, created: false, revision: 2 });
      expect(await stored(reviewId)).toEqual(expected);
    },
  );

  it("GET on the unsubscribe link never unsubscribes; POST does, as JSON or as a page", async () => {
    const { id: tenantId } = await w.tenant();
    await applyPolicy(tenantId);
    const { html, handler } = await sendEmail(tenantId, "ord-unsub");
    const link = /href="([^"]*\/v1\/unsubscribe\/one-click\?token=[^"]+)"/
      .exec(html)![1]!
      .replaceAll("&amp;", "&");
    const suppressions = () =>
      withTenantTransaction(w.pool, tenantId, async (db) => {
        const { rows } = await db.query<{ n: number }>(
          "select count(*)::int as n from mail_suppression_v2 where tenant_id = $1",
          [tenantId],
        );
        return rows[0]!.n;
      });

    for (const url of [link, link.replace("/one-click?token=", "/")]) {
      const page = await handler(htmlGet(url));
      expect(page.status).toBe(200);
      expect(page.headers.get("content-type")).toContain("text/html");
      expect(page.headers.get("referrer-policy")).toBe("no-referrer");
      expect(page.headers.get("x-frame-options")).toBe("DENY");
      const csp = page.headers.get("content-security-policy")!;
      expect(csp).toContain("form-action 'self'");
      expect(csp).not.toContain("script-src");
      const body = await page.text();
      expect(body).not.toContain("<script");
      expectHashOnlyCsp(body, csp);
      const action = /<form method="post" action="([^"]+)"/
        .exec(body)![1]!
        .replaceAll("&amp;", "&");
      expect(`${APP}${action}`).toBe(url);
    }
    expect(await suppressions()).toBe(0);

    const api = await handler(new Request(link, { method: "POST" }));
    expect(api.status).toBe(200);
    expect(api.headers.get("content-type")).toContain("application/json");
    expect(await api.json()).toEqual({ unsubscribed: true });
    expect(await suppressions()).toBe(1);

    const browser = await handler(
      new Request(link, { method: "POST", headers: { accept: "text/html,*/*;q=0.8" } }),
    );
    expect(browser.status).toBe(200);
    expect(await browser.text()).toContain("You are unsubscribed");

    const bad = await handler(new Request(`${link}x`, { method: "POST" }));
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ error: expect.any(String) });
  });

  it("loads branding, reviewed items, reward and plan limits into the form view and page", async () => {
    const { id: tenantId } = await w.tenant();
    await applyPolicy(tenantId);
    await enableIncentive(tenantId);
    const starter = resolveEntitlements({ planTier: "starter", status: "active" });
    const { requests, collection, handler } = services(undefined, starter);
    const token = await seedOrder(requests, tenantId, "ord-form");
    await collection.submitByToken(token, { productId: "prod-mug", rating: 4, body: "Holds tea." });

    const json = await handler(new Request(`${APP}/v1/collect/${token}`));
    const view = (await json.json()) as CollectionFormView;
    expect(view).toEqual({
      orderId: "ord-form",
      storeName: "Test Store",
      accentColor: "#0F766E",
      logoUrl: "https://cdn.example.com/logo.png",
      incentiveDisclosure: DISCLOSURE,
      incentiveVersion: expect.stringMatching(/^[a-zA-Z0-9_-]{43}$/),
      incentiveRequiresMedia: true,
      allowVideo: false,
      items: [
        {
          lineItemId: "li-1",
          productId: "prod-mug",
          title: `Mug ${HOSTILE}`,
          imageUrl: null,
          alreadyReviewed: true,
        },
        {
          lineItemId: "li-2",
          productId: "prod-kettle",
          title: "Tea Kettle",
          imageUrl: "https://cdn.example.com/kettle.jpg",
          alreadyReviewed: false,
        },
      ],
      questions: [],
    });
    expect(JSON.stringify(view)).not.toContain(tenantId);
    expect(JSON.stringify(view)).not.toContain("@example.com");

    const res = await handler(htmlGet(`${APP}/v1/collect/${token}`));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    const csp = res.headers.get("content-security-policy")!;
    for (const directive of [
      "default-src 'none'",
      "img-src 'self' https: blob:",
      "media-src 'self' blob:",
      "connect-src 'self'",
      "base-uri 'none'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ]) {
      expect(csp).toContain(directive);
    }
    const html = await res.text();
    expectHashOnlyCsp(html, csp);
    expect(html).toContain("--accent:#0F766E");
    expect(html).toContain('<img src="https://cdn.example.com/logo.png" alt="Test Store"');
    expect(html).not.toContain("prod-excluded");
    expect(html).not.toContain("Gift Card");
    expect(html).not.toContain("insecure.jpg");
    const excluded = await handler(
      new Request(`${APP}/v1/collect/${token}/submit`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ productId: "prod-excluded", rating: 3, body: "Gift card." }),
      }),
    );
    expect(excluded.status).toBe(400);
    expect(await excluded.json()).toMatchObject({ error: "invalid_subject" });
    // No `?productId=`: the first item not yet reviewed is selected.
    expect(checkedValue(html, "productId")).toBe("prod-kettle");
    expect(checkedValue(html, "rating")).toBeNull();
    expect(html).toMatch(/value="prod-mug"[^>]*data-reviewed="1"/);
    expect(html.match(/<span class="done">&#10003; Reviewed<\/span>/g)).toHaveLength(1);
    expect(html).toContain("Mug &quot;&gt;&lt;img src=x onerror=alert(1)&gt;");
    expect(html).not.toContain("<img src=x");
    // The reward is disclosed before the submit button.
    expect(html.indexOf(DISCLOSURE)).toBeGreaterThan(0);
    expect(html.indexOf(DISCLOSURE)).toBeLessThan(html.indexOf('id="submit-btn"'));
    expect(html).toContain(
      "If it qualifies for a reward, watch for an email after our standard checks",
    );
    // Starter has no video reviews: the picker takes photos only.
    const accept = /id="media-input" accept="([^"]*)"/.exec(html)![1]!;
    expect(accept).toBe("image/jpeg,image/png,image/webp");
    expect(html).toContain('data-max-videos="0"');
    expect(html).toContain(`data-max-images="${MAX_IMAGES_PER_REVIEW}"`);
    expect(html).toContain(`data-max-image-bytes="${MAX_IMAGE_BYTES}"`);
    expect(html).not.toContain("Photos or video");

    // `?productId=` and a clamped `?rating=` are pre-selected.
    const picked = await (
      await handler(htmlGet(`${APP}/v1/collect/${token}?productId=prod-mug&rating=9`))
    ).text();
    expect(checkedValue(picked, "productId")).toBe("prod-mug");
    expect(checkedValue(picked, "rating")).toBe("5");
    expect(picked).toContain('data-show="5"');

    for (const product of ["unavailable", "prod-mug&productId=another"]) {
      const stale = await (
        await handler(htmlGet(`${APP}/v1/collect/${token}?productId=${product}&rating=5`))
      ).text();
      expect(checkedValue(stale, "productId")).not.toBeNull();
      expect(checkedValue(stale, "rating")).toBeNull();
      expect(stale).toContain('data-show=""');
    }

    // With the program off the page carries no disclosure and no reward note.
    await enableIncentive(tenantId, { enabled: false });
    const off = await (await handler(htmlGet(`${APP}/v1/collect/${token}`))).text();
    expect(off).not.toContain(DISCLOSURE);
    expect(off).not.toContain("thank-you reward");
  });

  it("escapes hostile view and query values and refuses an unsafe accent", async () => {
    const view: CollectionFormView = {
      orderId: "o-1",
      shopUrl: "https://shop.example.com/",
      storeName: `</title><script>alert(1)</script>`,
      accentColor: "red;}body{display:none" as CollectionFormView["accentColor"],
      logoUrl: null,
      incentiveDisclosure: `<b>${HOSTILE}</b>`,
      incentiveRequiresMedia: false,
      allowVideo: true,
      items: [
        {
          lineItemId: "l1",
          productId: `p"1`,
          title: HOSTILE,
          imageUrl: null,
          alreadyReviewed: false,
        },
        {
          lineItemId: "l2",
          productId: "p2",
          title: "Plain",
          imageUrl: null,
          alreadyReviewed: true,
        },
      ],
      questions: [
        {
          attributeKey: "fit",
          kind: "single_choice",
          label: HOSTILE,
          helpText: `<b>${HOSTILE}</b>`,
          required: true,
          sortOrder: 0,
          options: [HOSTILE, "Plain"],
          forProductIds: [`p"1`],
        },
      ],
    };
    const collection = {
      loadFormByToken: async () => view,
    } as unknown as CollectionService;
    const handler = createCollectionHandler({
      collection,
      requests: { handleOneClickUnsubscribe: async () => ({ ok: false, error: "x" }) },
    });

    const res = await handler(
      htmlGet(`${APP}/v1/collect/tok?productId=${encodeURIComponent(`p"1`)}&rating=-3`),
    );
    const html = await res.text();
    expect(html).toContain(
      'href="https://shop.example.com/" target="_blank" rel="noopener noreferrer">Shop</a>',
    );
    expect(html).toContain('popovertarget="review-help">Help</button>');
    const unsafe = await createCollectionHandler({
      collection: {
        ...collection,
        loadFormByToken: async () => ({ ...view, shopUrl: "javascript:alert(1)" }),
      },
      requests: { handleOneClickUnsubscribe: async () => ({ ok: false, error: "x" }) },
    })(htmlGet(`${APP}/v1/collect/tok`));
    expect(await unsafe.text()).not.toContain(">Shop</a>");
    expectHashOnlyCsp(html, res.headers.get("content-security-policy")!);
    expect(html.match(/<script>/g)).toHaveLength(1);
    expect(html).not.toContain("<script>alert");
    expect(html).not.toContain("<b>");
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;/title&gt;&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("--accent:#111827");
    expect(html).not.toContain("red;}body");
    expect(checkedValue(html, "productId")).toBe("p&quot;1");
    expect(checkedValue(html, "rating")).toBe("1");
    expect(/id="media-input" accept="([^"]*)"/.exec(html)![1]).toContain("video/mp4");

    // Unknown product and a non-number rating fall back to the first unreviewed item and no rating.
    const fallback = await (
      await handler(htmlGet(`${APP}/v1/collect/tok?productId=%3Cscript%3E&rating=abc`))
    ).text();
    expect(fallback).not.toContain("<script>alert");
    expect(fallback).not.toContain("%3Cscript");
    expect(checkedValue(fallback, "productId")).toBe("p&quot;1");
    expect(checkedValue(fallback, "rating")).toBeNull();
  });

  it("recovers only a committed attempt for this link and product without another revision", async () => {
    const { id } = await w.tenant();
    const other = await w.tenant();
    await applyPolicy(id);
    await applyPolicy(other.id);
    const { requests } = services();
    const token = await seedOrder(requests, id, "same-order");
    const otherToken = await seedOrder(requests, other.id, "same-order");
    const app = await reviewsAppPool(w.pool);
    try {
      const core = createReviewCore({ pool: app, clock: w.clock, keyring });
      const collection = createCollectionService({ pool: app, clock: w.clock, keyring, core });
      const handler = createCollectionHandler({ collection, requests });
      const post = (commandId: string, link = token, productId = "prod-mug", body = "Holds tea.") =>
        handler(
          new Request(`${APP}/v1/collect/${link}/submit`, {
            method: "POST",
            headers: { "content-type": "application/json", "idempotency-key": commandId },
            body: JSON.stringify({ productId, rating: 4, body }),
          }),
        );
      const receipt = (commandId: string, link = token, productId = "prod-mug") =>
        handler(
          new Request(`${APP}/v1/collect/${link}/receipt?productId=${productId}`, {
            headers: { "idempotency-key": commandId },
          }),
        );
      const refused = randomUUID();
      const invalid = await handler(
        new Request(`${APP}/v1/collect/${token}/submit`, {
          method: "POST",
          headers: { "content-type": "application/json", "idempotency-key": refused },
          body: JSON.stringify({
            productId: "prod-kettle",
            rating: 4,
            body: "Good.",
            customAnswers: { unknown: "Large" },
          }),
        }),
      );
      expect(invalid.status).toBe(400);
      expect(await (await receipt(refused, token, "prod-kettle")).json()).toEqual({
        confirmed: false,
      });
      const first = randomUUID();
      const edit = randomUUID();
      const created = await post(first);
      expect(created.status).toBe(201);
      expect(created.headers.get("idempotency-key")).toBe(first);
      const { reviewId } = (await created.json()) as { reviewId: string };
      expect((await post(first, token, "prod-mug", "Another draft")).status).toBe(409);
      expect((await post(first, token, "prod-kettle")).status).toBe(409);
      expect((await post("not-a-uuid")).status).toBe(400);
      expect((await receipt("bad")).status).toBe(400);
      const positive = await receipt(first);
      expect(positive.status).toBe(200);
      expect(positive.headers.get("idempotency-key")).toBe(first);
      expect(positive.headers.get("cache-control")).toBe("no-store");
      expect(await positive.json()).toEqual({ confirmed: true });
      expect(await (await receipt(edit)).json()).toEqual({ confirmed: false });
      expect(await (await receipt(first, token, "prod-kettle")).json()).toEqual({
        confirmed: false,
      });
      expect(await (await receipt(first, otherToken)).json()).toEqual({ confirmed: false });
      expect((await receipt(first, token, "prod-excluded")).status).toBe(404);
      expect((await receipt(first, token + "x")).status).toBe(401);
      w.clock.advance(1000);
      const renewed = requests.mintLinkForOrder(id, "same-order")!;
      expect(renewed).not.toBe(token);
      expect(await (await receipt(first, renewed)).json()).toEqual({ confirmed: false });
      const edits = await Promise.all([post(edit), post(edit)]);
      expect(edits.map((r) => r.status).toSorted()).toEqual([200, 409]);
      expect(await (await receipt(edit)).json()).toEqual({ confirmed: true });
      expect(
        (await w.pool.query("select current_revision from review where id=$1", [reviewId])).rows,
      ).toEqual([{ current_revision: 2 }]);
      expect((await post(first, otherToken)).status).toBe(201);
      expect((await app.query("select 1 from collection_command")).rowCount).toBe(0);
      const attempts = (tenant: string) =>
        withTenantTransaction(
          app,
          tenant,
          async (db) => (await db.query("select 1 from collection_command")).rowCount,
        );
      expect(await attempts(id)).toBe(2);
      expect(await attempts(other.id)).toBe(1);
      // Receipt lookup is read-only even if another edit has since landed.
      expect(await (await receipt(first)).json()).toEqual({ confirmed: true });
      const limited = createCollectionHandler({
        collection,
        requests,
        publicIpRateLimitPerMinute: 1,
      });
      const check = () =>
        limited(
          new Request(`${APP}/v1/collect/${token}/receipt?productId=prod-mug`, {
            headers: { "idempotency-key": first },
          }),
        );
      expect((await check()).status).toBe(200);
      expect((await check()).status).toBe(429);
      await w.core.eraseReview(id, reviewId);
      expect(await (await receipt(first)).json()).toEqual({ confirmed: false });
      const open = await w.core.outbox(id, { open: true });
      await w.core.markOutboxDone(
        id,
        open.map((job) => job.id),
      );
      await w.core.finalizeErasure(id, reviewId);
      expect(await attempts(id)).toBe(0);
      expect(await attempts(other.id)).toBe(1);
      await w.pool.query(
        `update review_request_order set items=jsonb_set(items,'{0,lineItemId}','"replacement-line"') where tenant_id=$1`,
        [other.id],
      );
      expect(await (await receipt(first, otherToken)).json()).toEqual({ confirmed: false });
      await requests.handleCustomerRedact(other.id, "cust-same-order", null);
      expect((await receipt(first, otherToken)).status).toBe(404);
    } finally {
      await app.end();
    }
  });

  it("rolls back acceptance if the sent invitation cannot transition to submitted", async () => {
    const { id } = await w.tenant();
    await applyPolicy(id);
    const orderId = "refuse-attribution";
    const { requests, collection } = await sendEmail(id, orderId);
    const token = requests.mintLinkForOrder(id, orderId)!;
    const command = randomUUID();
    await w.pool.query(`
      create function refuse_attribution() returns trigger language plpgsql as $$
      begin
        raise exception 'synthetic attribution failure';
      end $$;
      create trigger refuse_attribution before update of state on request
      for each row when (old.order_id = 'refuse-attribution' and new.state = 'submitted')
      execute function refuse_attribution();
    `);
    await expect(
      collection.submitByToken(token, { productId: "prod-mug", rating: 5, body: "Good." }, command),
    ).rejects.toThrow("synthetic attribution failure");
    expect(await collection.hasSubmissionReceipt(token, "prod-mug", command)).toBe(false);
    expect((await w.pool.query("select 1 from review where tenant_id=$1", [id])).rowCount).toBe(0);
    expect(
      (await w.pool.query("select state,submitted_at from request where tenant_id=$1", [id])).rows,
    ).toEqual([{ state: "sent", submitted_at: null }]);
  });

  it("marks only sent invitations submitted and preserves a terminal delivery state", async () => {
    const { id } = await w.tenant();
    await applyPolicy(id);
    const orderId = "protect-complaint";
    const { requests, collection } = await sendEmail(id, orderId);
    const token = requests.mintLinkForOrder(id, orderId)!;
    const input = { productId: "prod-mug", rating: 3, body: "Holds tea." };
    const state = async () =>
      (await w.pool.query("select state,submitted_at from request where tenant_id=$1", [id])).rows;
    await collection.submitByToken(token, input, randomUUID());
    const submittedAt = w.clock.now();
    expect(await state()).toEqual([{ state: "submitted", submitted_at: submittedAt }]);
    w.clock.advance(1000);
    await collection.submitByToken(token, input, randomUUID());
    expect(await state()).toEqual([{ state: "submitted", submitted_at: submittedAt }]);
    await w.pool.query("update request set state='complained' where tenant_id=$1", [id]);
    await collection.submitByToken(token, input, randomUUID());
    expect(await state()).toEqual([{ state: "complained", submitted_at: submittedAt }]);
  });

  it.each(["shopify", "commerce"] as const)(
    "uses the same query budget for present and missing signed-link receipts on %s",
    async (host) => {
      const { id } = await w.core.createTenant({ host, shopKey: `receipt-${host}.example.com` });
      await applyPolicy(id);
      const { requests } = services();
      const token = await seedOrder(requests, id, "receipt-bench");
      const app = await reviewsAppPool(w.pool, 1);
      try {
        const core = createReviewCore({ pool: app, clock: w.clock, keyring });
        const collection = createCollectionService({ pool: app, clock: w.clock, keyring, core });
        const command = randomUUID();
        const productId = "prod-mug";
        await collection.submitByToken(
          token,
          { productId, rating: 3, body: "Holds tea." },
          command,
        );
        let baseline: number | undefined;
        for (const present of [true, false]) {
          const lookup = () =>
            collection.hasSubmissionReceipt(token, productId, present ? command : randomUUID());
          const counter = vi.spyOn(pg.Client.prototype, "query");
          let calls: number;
          try {
            expect(await lookup()).toBe(present);
            calls = counter.mock.calls.length;
            baseline ??= calls;
            expect(calls).toBeGreaterThan(0);
            // Includes BEGIN, tenant scoping, lifecycle, order, invitation, profile, policy,
            // command and COMMIT for a single eligible product and UUID request identity.
            expect(calls).toBeLessThanOrEqual(9);
            expect(calls).toBe(baseline);
          } finally {
            counter.mockRestore();
          }
          if (process.env.REVIEWS_RECEIPT_BENCH !== "1") continue;
          const elapsedMs: number[] = [];
          let nodeCpuMs = 0;
          for (let i = 0; i < 100; i++) {
            const cpu = process.cpuUsage();
            const start = performance.now();
            const confirmed = await lookup();
            elapsedMs.push(performance.now() - start);
            const { user, system } = process.cpuUsage(cpu);
            nodeCpuMs += (user + system) / 1000;
            expect(confirmed).toBe(present);
          }
          const sorted = elapsedMs.toSorted((a, b) => a - b);
          const total = sorted.reduce((sum, ms) => sum + ms, 0);
          console.info(
            JSON.stringify({
              host,
              present,
              calls,
              samples: elapsedMs.length,
              p50Ms: sorted[49],
              p95Ms: sorted[94],
              p99Ms: sorted[98],
              checksPerSecond: (elapsedMs.length * 1000) / total,
              nodeCpuMs,
              nodePeakRssKiB: process.resourceUsage().maxRSS,
              elapsedMs,
            }),
          );
        }
      } finally {
        await app.end();
      }
    },
    60_000,
  );

  it("serves the preview page without a token or database, with submissions off", async () => {
    const untouchable = new Proxy({} as CollectionService, {
      get() {
        throw new Error("the preview must not use the collection service");
      },
    });
    const handler = createCollectionHandler({
      collection: untouchable,
      requests: { handleOneClickUnsubscribe: async () => ({ ok: false, error: "x" }) },
    });
    const res = await handler(htmlGet(`${APP}/v1/collect/preview?productId=sample-2&rating=4`));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const html = await res.text();
    expectHashOnlyCsp(html, res.headers.get("content-security-policy")!);
    expect(html).toContain("<strong>Preview only</strong> This test link cannot send a review.");
    expect(html).toContain("<span>Your store</span>");
    expect(html).toMatch(/<button class="submit" type="submit" id="submit-btn" disabled>/);
    expect(html).toContain('data-submit-url=""');
    expect(html).toContain("Sample product");
    expect(checkedValue(html, "productId")).toBe("sample-2");
    expect(checkedValue(html, "rating")).toBe("4");
    const arabic = await handler(
      new Request(`${APP}/v1/collect/preview?lang=ar&productId=sample-1&rating=2`, {
        headers: { accept: "text/html", "accept-language": "fr-CA" },
      }),
    );
    expect(arabic.status).toBe(200);
    const localized = await arabic.text();
    expect(localized).toContain('<html lang="ar" dir="rtl">');
    expect(checkedValue(localized, "productId")).toBe("sample-1");
    expect(checkedValue(localized, "rating")).toBe("2");
    expect(localized).toContain('data-submit-url=""');
    expect(localized).toContain('id="submit-btn" disabled');

    // Plain API callers get the page too: there is no form context to return.
    expect((await handler(new Request(`${APP}/v1/collect/preview`))).status).toBe(200);
  });

  it("ships an inline script that parses", async () => {
    const handler = createCollectionHandler({
      collection: {} as CollectionService,
      requests: { handleOneClickUnsubscribe: async () => ({ ok: false, error: "x" }) },
    });
    const html = await (await handler(htmlGet(`${APP}/v1/collect/preview`))).text();
    const script = /<script>([\s\S]*?)<\/script>/.exec(html)![1]!;
    expect(() => new Function(script)).not.toThrow();
  });
});
