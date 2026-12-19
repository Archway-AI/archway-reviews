import { renderToStaticMarkup } from "react-dom/server";
import { REJECTION_REASONS } from "../../../src/domain/reasons.ts";
import { describe, expect, it, vi } from "vitest";
import {
  ADMIN_IMPORT_FORMATS,
  ADMIN_SECTION_IDS,
  AiGovernancePanel,
  createShopifyEmbeddedAdminClient,
  ImportFormatPicker,
  IncentivesPanel,
  IntegrationsAndBillingPanel,
  QaModerationPanel,
  BlindModerationQueuePanel,
  CheckoutCroLiftDashboard,
  createReviewsAdminClient,
  ImporterReportPanel,
  ProductGroupsPanel,
  ProfileConfigDiffPanel,
  ReplyComposerPanel,
  RequestHealthCard,
  ReviewsAdminApiError,
  ReviewsAdminApp,
  ReviewsAdminWorkspace,
  SyndicationFeedsPanel,
  buildReviewsAdminNavItems,
} from "../src/index.tsx";

const queueItem = {
  review: {
    id: "rev-101",
    subjectKind: "product" as const,
    productId: "prod-1",
    authorDisplayName: "Jordan",
    state: "pending" as const,
    submittedAt: new Date("2026-12-01T10:00:00.000Z"),
    pending: {
      n: 1,
      title: "Solid cover",
      body: "Pages felt sturdy and colors looked sharp.",
      submittedAt: new Date("2026-12-01T10:00:00.000Z"),
      screening: "flagged" as const,
      flags: [],
    },
  },
  published: null,
};

const buttons = (html: string): { label: string; disabled: boolean }[] =>
  [...html.matchAll(/<button([^>]*)>([\s\S]*?)<\/button>/g)].map((m) => ({
    label: (m[2] ?? "").replaceAll("<!-- -->", ""),
    disabled: /\sdisabled(=|\s|$)/.test(m[1] ?? ""),
  }));

interface RecordedCall {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly redirect: RequestRedirect | undefined;
  readonly body: unknown;
}

function mockFetch(responses: readonly { status: number; body: unknown }[]) {
  const calls: RecordedCall[] = [];
  let i = 0;
  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    calls.push({
      url,
      method: init.method ?? "GET",
      headers: init.headers as Record<string, string>,
      redirect: init.redirect,
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
    });
    const r = responses[Math.min(i, responses.length - 1)] ?? { status: 200, body: {} };
    i += 1;
    return new Response(JSON.stringify(r.body), { status: r.status });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

describe("Reviews Admin UI (@archwayai/ui)", () => {
  it("renders a strictly rating-blind moderation queue (zero star/rating values on undecided reviews)", () => {
    const html = renderToStaticMarkup(
      <BlindModerationQueuePanel
        items={[
          {
            review: {
              id: "rev-101",
              subjectKind: "product",
              productId: "prod-1",
              authorDisplayName: "Jordan",
              state: "pending",
              submittedAt: new Date("2026-12-01T10:00:00.000Z"),
              pending: {
                n: 1,
                title: "Solid cover",
                body: "Pages felt sturdy and colors looked sharp.",
                submittedAt: new Date("2026-12-01T10:00:00.000Z"),
                screening: "clean",
                flags: [],
              },
            },
            published: null,
          },
        ]}
      />,
    );
    expect(html).toContain("Blind Moderation Queue");
    expect(html).toContain("Pages felt sturdy and colors looked sharp.");
    expect(html).toContain("FTC 16 CFR 465");
    expect(html).not.toContain("★");
    expect(html).not.toContain("out of 5");
  });

  it("renders Request Health Card, Checkout CRO Lift Dashboard, Importer Panel, Profile Diff Panel, and full Shell", () => {
    const healthHtml = renderToStaticMarkup(
      <RequestHealthCard
        byState={{ sent: 42, submitted: 18, not_requested: 9 }}
        byExitReason={{ no_consent: 5, suppressed: 2, recent_request: 2 }}
      />,
    );
    expect(healthHtml).toContain("Request Health");
    expect(healthHtml).toContain("no_consent");
    expect(healthHtml).toContain("42");

    const croHtml = renderToStaticMarkup(
      <CheckoutCroLiftDashboard
        report={{
          experimentId: "exp_checkout_reviews_banner_v1",
          controlVariantKey: "control",
          variants: [
            {
              variantKey: "control",
              sessions: 1000,
              orders: 400,
              revenueCents: 2_400_000,
              completionRate: 0.4,
              revenuePerSessionCents: 2400,
              aovCents: 6000,
              liftVsControl: null,
            },
            {
              variantKey: "rating_plus_trust_grid",
              sessions: 1000,
              orders: 480,
              revenueCents: 3_120_000,
              completionRate: 0.48,
              revenuePerSessionCents: 3120,
              aovCents: 6500,
              liftVsControl: {
                completionRateRelative: 0.2,
                completionRateAbsolute: 0.08,
                rpsRelative: 0.3,
                rpsDeltaCents: 720,
                aovRelative: 0.0833,
                aovDeltaCents: 500,
                completionZScore: 3.6,
                completionPValue: 0.0003,
                rpsZScore: 3.1,
                rpsPValue: 0.002,
                bayesianProbToBeatControl: 0.999,
                isStatisticallySignificant: true,
              },
            },
          ],
        }}
      />,
    );
    expect(croHtml).toContain("Checkout CRO Lift");
    expect(croHtml).toContain("rating_plus_trust_grid");
    expect(croHtml).toContain("+20.0%");
    expect(croHtml).toContain("Significant");

    const importHtml = renderToStaticMarkup(
      <ImporterReportPanel
        report={{
          batchId: "batch-1",
          source: "import_okendo",
          counts: {
            total: 100,
            created: 92,
            publishedOnImport: 88,
            queuedForModeration: 4,
            merged: 5,
            remoderationOpened: 1,
            tombstoneSkipped: 2,
            unmapped: 1,
            conflicts: 0,
          },
          unmapped: [{ rowIndex: 77, reason: "product_unmatched" }],
          conflicts: [],
          rejectedMediaUrls: [],
        }}
      />,
    );
    expect(importHtml).toContain("import_okendo");
    expect(importHtml).toContain("92");

    const profileHtml = renderToStaticMarkup(
      <ProfileConfigDiffPanel
        baseVersion={2}
        planHash="abcdef1234567890"
        changes={[{ path: "publishPolicy.deadline_days", op: "change", before: 14, after: 7 }]}
      />,
    );
    expect(profileHtml).toContain("reviews-profile.json");
    expect(profileHtml).toContain("publishPolicy.deadline_days");
    expect(profileHtml).toContain("abcdef123456");

    const shellHtml = renderToStaticMarkup(
      <ReviewsAdminApp activeSection="moderation" queueItems={[]} />,
    );
    expect(shellHtml).toContain("Archway Reviews");
  });

  it("renders every section in ReviewsAdminApp, including replies, groups, feeds and all importers", () => {
    const html = renderToStaticMarkup(
      <ReviewsAdminApp
        activeSection="groups"
        queueItems={[queueItem]}
        replyTarget={{ reviewId: "rev-101", reviewExcerpt: "Pages felt sturdy." }}
        productGroups={[
          {
            groupKey: "storybook-family",
            scope: "sku_family",
            title: "Storybook hardcover family",
            productIds: ["p1", "p2", "p3"],
            shareCount: 2,
          },
        ]}
        feedStatus={{ meta_commerce: { lastExportCount: 1234, lastExportedAt: "2026-12-15" } }}
      />,
    );
    for (const text of [
      "Blind Moderation Queue",
      "Reply Composer",
      "Product Review Groups",
      "Syndication Feeds",
      "Supported formats",
      "PowerReviews CSV",
      "PowerReviews XML",
      "Yotpo CSV",
      "Judge.me CSV",
      "Okendo CSV",
      "Trustpilot CSV",
      "Product Groups",
      "Replies",
    ]) {
      expect(html).toContain(text);
    }
    expect(html).toContain('id="feeds"');
    expect(html).toContain('id="groups"');
    expect(html).toContain('id="replies"');
  });

  it("offers every closed 16 CFR 465.7(b) rejection reason and disables actions without handlers", () => {
    const readOnly = buttons(
      renderToStaticMarkup(<BlindModerationQueuePanel items={[queueItem]} />),
    );
    expect(REJECTION_REASONS).toHaveLength(7);
    expect(readOnly.map((b) => b.label)).toEqual([
      "Publish",
      ...REJECTION_REASONS.map((r) => `Reject: ${r}`),
    ]);
    expect(readOnly.every((b) => b.disabled)).toBe(true);

    const wired = buttons(
      renderToStaticMarkup(
        <BlindModerationQueuePanel items={[queueItem]} onPublish={() => {}} onReject={() => {}} />,
      ),
    );
    expect(wired).toHaveLength(8);
    expect(wired.some((b) => b.disabled)).toBe(false);

    const plan = {
      baseVersion: 3,
      planHash: "abcdef0123456789",
      changes: [{ op: "change" as const, path: "/x", before: 1, after: 2 }],
    };
    const applyButton = (html: string) =>
      buttons(html).find((b) => b.label.includes("Apply Profile"));
    expect(applyButton(renderToStaticMarkup(<ProfileConfigDiffPanel {...plan} />))?.disabled).toBe(
      true,
    );
    expect(
      applyButton(renderToStaticMarkup(<ProfileConfigDiffPanel {...plan} onApply={() => {}} />))
        ?.disabled,
    ).toBe(false);

    // ReviewsAdminApp forwards onPublish / onReject / onApplyProfile to the panels.
    const appButtons = (extra: Record<string, unknown>) =>
      buttons(
        renderToStaticMarkup(
          <ReviewsAdminApp
            activeSection="moderation"
            queueItems={[queueItem]}
            profilePlan={plan}
            {...extra}
          />,
        ),
      ).filter(
        (b) =>
          b.label === "Publish" ||
          b.label.startsWith("Reject:") ||
          b.label.includes("Apply Profile"),
      );
    const unwired = appButtons({});
    expect(unwired).toHaveLength(9);
    expect(unwired.every((b) => b.disabled)).toBe(true);
    const appWired = appButtons({
      onPublish: () => {},
      onReject: () => {},
      onApplyProfile: () => {},
    });
    expect(appWired).toHaveLength(9);
    expect(appWired.some((b) => b.disabled)).toBe(false);
  });

  it("never renders ratings, stars or sentiment in the blind moderation queue", () => {
    // Smuggle rating & sentiment past the type: the panel must still never surface them.
    const smuggled = {
      ...queueItem,
      rating: 1,
      sentiment: "very_negative",
      review: { ...queueItem.review, rating: 1, sentiment: "very_negative" },
    } as typeof queueItem;
    const html = renderToStaticMarkup(<BlindModerationQueuePanel items={[smuggled]} />);
    const content = html.slice(html.indexOf('data-slot="card-content"'));
    expect(content).toContain("Pages felt sturdy");
    expect(content).not.toMatch(/★|☆|out of 5|rating|sentiment|very_negative/i);
    expect(html).not.toMatch(/★|☆|out of 5|data-rating|very_negative/);
  });

  it("surfaces FTC 16 CFR 465.7(a) lint findings and disables send for coercive drafts", () => {
    const coercive = renderToStaticMarkup(
      <ReplyComposerPanel
        reviewId="rev-101"
        initialBody="We will give you a refund if you remove your review, otherwise our lawyer will be in touch."
      />,
    );
    expect(coercive).toContain("FTC 465.7(a)");
    expect(coercive).toContain('data-lint-rule="conditional_incentive"');
    expect(coercive).toContain('data-lint-rule="legal_threat"');
    expect(coercive).toContain("Coercion / refund-for-removal");
    expect(coercive).toMatch(/<button[^>]*disabled=""[^>]*>Send Reply<\/button>/);

    const refund = renderToStaticMarkup(
      <ReplyComposerPanel
        reviewId="rev-101"
        initialBody="Happy to help in exchange for a refund."
      />,
    );
    expect(refund).toContain('data-lint-rule="conditional_incentive"');

    const clean = renderToStaticMarkup(
      <ReplyComposerPanel
        reviewId="rev-101"
        initialBody="Thanks for the feedback, we have shared it with our print team."
        initialEmailed
      />,
    );
    expect(clean).toContain("Lint clean");
    expect(clean).toContain("Immutable once emailed");
    expect(clean).not.toMatch(/<button[^>]*disabled=""[^>]*>Send Reply<\/button>/);

    const publicOnly = renderToStaticMarkup(
      <ReplyComposerPanel reviewId="rev-101" initialBody="Thanks!" />,
    );
    expect(publicOnly).not.toContain("Immutable once emailed");
  });

  it("renders product groups and syndication feeds without secret hashes", () => {
    const groups = renderToStaticMarkup(
      <ProductGroupsPanel
        groups={[
          {
            groupKey: "eu-store",
            scope: "regional_store",
            title: "EU storefront",
            productIds: ["p1"],
          },
        ]}
        onCreateGroup={() => undefined}
      />,
    );
    expect(groups).toContain("Regional store");
    expect(groups).toContain("1 products");
    expect(groups).toContain("— cross-store shares");
    expect(groups).toContain("New Group");

    const feeds = renderToStaticMarkup(<SyndicationFeedsPanel />);
    for (const channel of ["google_v2_4", "meta_commerce", "tiktok_shop", "retail_syndication"]) {
      expect(feeds).toContain(`data-channel="${channel}"`);
    }
    expect(feeds.match(/Rotate Feed Token/g)).toHaveLength(4);
    expect(feeds).not.toMatch(/hash|secret/i);
  });

  it("createReviewsAdminClient sends typed requests with injected auth headers", async () => {
    const { calls, fetchImpl } = mockFetch([
      { status: 200, body: { items: [queueItem] } },
      { status: 200, body: { id: "rep-1", reviewId: "rev/1", shownOnSite: true, emailed: false } },
      { status: 200, body: { experiments: [] } },
      { status: 200, body: { upsertedRows: 3 } },
      { status: 200, body: { batchId: "b" } },
      { status: 200, body: { channel: "tiktok_shop", token: "t" } },
      { status: 200, body: { changes: [] } },
      { status: 200, body: { version: 4, changed: true } },
      { status: 200, body: { groups: [] } },
      { status: 200, body: {} },
    ]);
    const client = createReviewsAdminClient({
      baseUrl: "https://bff.example.com/reviews/",
      fetchImpl,
      getHeaders: async () => ({ authorization: "Bearer server-side-token" }),
    });

    const queue = await client.getModerationQueue();
    expect(queue[0]?.review.submittedAt).toBeInstanceOf(Date);
    await client.postReply("rev/1", { body: "Thanks", shownOnSite: true, emailed: false });
    expect(await client.listExperiments()).toEqual([]);
    await client.refreshExperimentRollups();
    await client.runImport({ format: "powerreviews_xml", payload: "<reviews/>" });
    await client.rotateFeedToken("tiktok_shop");
    await client.planProfile({ schema: 1 });
    await client.applyProfile({ profile: { schema: 1 }, expectedVersion: 3, planHash: "abc" });
    expect(await client.listProductGroups()).toEqual([]);
    await client.decideReview("rev-1", { decision: { kind: "publish" }, commandId: "cmd-1" });

    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "GET https://bff.example.com/reviews/v1/admin/moderation/queue",
      "POST https://bff.example.com/reviews/v1/admin/reviews/rev%2F1/replies",
      "GET https://bff.example.com/reviews/v1/admin/experiments",
      "POST https://bff.example.com/reviews/v1/admin/experiments/rollup",
      "POST https://bff.example.com/reviews/v1/admin/imports",
      "POST https://bff.example.com/reviews/v1/admin/feeds/tiktok_shop/rotate",
      "POST https://bff.example.com/reviews/v1/admin/profile/diff",
      "POST https://bff.example.com/reviews/v1/admin/profile/apply",
      "GET https://bff.example.com/reviews/v1/admin/product-groups",
      "POST https://bff.example.com/reviews/v1/admin/moderation/items/rev-1/decide",
    ]);
    expect(calls.every((c) => c.headers.authorization === "Bearer server-side-token")).toBe(true);
    expect(calls[0]?.headers["content-type"]).toBeUndefined();
    expect(calls[1]?.headers["content-type"]).toBe("application/json");
    expect(calls[1]?.body).toEqual({ body: "Thanks", shownOnSite: true, emailed: false });
    expect(calls[4]?.body).toEqual({ format: "powerreviews_xml", payload: "<reviews/>" });
    expect(calls[6]?.body).toEqual({ proposal: { schema: 1 } });
    expect(calls[7]?.body).toEqual({
      proposal: { schema: 1 },
      expectedVersion: 3,
      planHash: "abc",
    });
    expect(calls[9]?.body).toEqual({ decision: { kind: "publish" }, commandId: "cmd-1" });
  });

  it("createReviewsAdminClient throws ReviewsAdminApiError on 403 and 409", async () => {
    const { fetchImpl } = mockFetch([
      { status: 403, body: { error: "actor_not_allowed" } },
      { status: 409, body: { error: "stale_revision", detail: { expected: 2 } } },
    ]);
    const client = createReviewsAdminClient({ baseUrl: "https://bff.example.com", fetchImpl });

    const forbidden = await client
      .applyProfile({ profile: {}, expectedVersion: 1, planHash: "h" })
      .catch((e: unknown) => e);
    expect(forbidden).toBeInstanceOf(ReviewsAdminApiError);
    expect(forbidden).toMatchObject({ status: 403, code: "actor_not_allowed" });

    const conflict = await client
      .decideReview("rev-1", { decision: {}, commandId: "c" })
      .catch((e: unknown) => e);
    expect(conflict).toBeInstanceOf(ReviewsAdminApiError);
    expect(conflict).toMatchObject({
      status: 409,
      code: "stale_revision",
      detail: { expected: 2 },
    });
    expect((conflict as Error).message).toContain("409");
  });
});

const now = new Date("2026-12-01T10:00:00Z");
const question = {
  id: "q1",
  productId: "mug-1",
  authorDisplayName: "Casey",
  body: "Is the glaze matte?",
  state: "pending",
  submittedAt: now,
  publishedAt: null,
} as const;
const summary = {
  productId: "mug-1",
  sourceReviewCount: 37,
  minRatingSeen: 1,
  maxRatingSeen: 5,
  positiveThemes: ["Comfortable grip"],
  criticalThemes: ["Chips easily"],
  summaryText: "Easy to hold but prone to chipping.",
  modelId: "sample",
  inputHash: "abc",
  generatedAt: now,
};
const draft = {
  draftBody: "Thanks for telling us about the glaze.",
  lint: { clean: true, hits: [] },
  requiresHumanApproval: true,
} as const;
const programInput = {
  enabled: true,
  rewardType: "percentage_off",
  rewardValue: 15,
  currencyCode: null,
  minOrderCents: null,
  codePrefix: "MUG",
  expiresInDays: 30,
  requireMedia: true,
  disclosureText: "Reviewers receive a coupon regardless of rating.",
} as const;
const program = { ...programInput, tenantId: "fieldwork", updatedAt: now };
const issuance = {
  id: "issue-1",
  tenantId: program.tenantId,
  reviewId: "rev-1",
  rewardType: program.rewardType,
  rewardValue: 15,
  currencyCode: null,
  couponCode: "MUG-ABCD",
  externalDiscountId: null,
  provider: "sample",
  state: "issued",
  issuedAt: now,
  expiresAt: new Date("2026-12-31T10:00:00Z"),
  revokedAt: null,
  erasedAt: null,
} as const;
const endpoint = {
  id: "hook-1",
  url: "https://example.com/events",
  topics: ["review.published", "answer.published"],
  enabled: true,
  createdAt: now,
  updatedAt: now,
};
const subscription = {
  planTier: "growth",
  billingInterval: "monthly",
  status: "active",
  externalSubscriptionId: null,
  monthlyOrderLimit: 750,
  currentPeriodEnd: null,
  updatedAt: now,
} as const;
const billing = {
  subscription,
  entitlements: {
    planTier: subscription.planTier,
    status: subscription.status,
    active: true,
    inGracePeriod: false,
    monthlyOrderLimit: 750,
    capabilities: {
      checkoutCro: true,
      productGroups: true,
      qaAndAi: true,
      outboundWebhooks: true,
      mcpAccess: false,
      videoReviews: true,
      incentiveCoupons: true,
      syndicationChannels: [],
    },
  },
};

describe("Admin console parity", () => {
  it("offers all ten supported import formats", () => {
    const formats = [
      "judgeme",
      "okendo",
      "trustpilot",
      "powerreviews_csv",
      "powerreviews_xml",
      "yotpo",
      "loox",
      "junip",
      "klaviyo",
      "reviewsio",
    ];
    expect(ADMIN_IMPORT_FORMATS).toEqual(formats);
    const html = renderToStaticMarkup(<ImportFormatPicker />);
    expect([...html.matchAll(/data-format="([^"]+)"/g)].map((m) => m[1])).toEqual(formats);
  });

  it("shows question states without leaking private fields or rating signals", () => {
    const pending = {
      ...question,
      email: "private@example.com",
      rating: 1,
      sentiment: "very_negative",
    };
    const html = renderToStaticMarkup(
      <QaModerationPanel
        questions={[pending, { ...question, id: "q2", state: "hidden" }]}
        onModerate={() => {}}
      />,
    );
    for (const field of [
      question.authorDisplayName,
      question.productId,
      question.body,
      "pending",
      "hidden",
    ])
      expect(html).toContain(field);
    expect(html).not.toMatch(/@example|★|☆|very_negative|data-rating|out of 5/i);
    expect(buttons(html)).toEqual(
      expect.arrayContaining([
        { label: "Publish", disabled: false },
        { label: "Hide", disabled: false },
      ]),
    );
    expect(html).not.toContain("Post Answer");
  });

  it.each([
    { body: "We will give you a refund if you remove your review.", disabled: true },
    { body: "Yes, the glaze is matte.", disabled: false },
    { body: "  ", disabled: true },
  ])("checks a merchant answer before enabling Post Answer ($body)", ({ body, disabled }) => {
    const html = renderToStaticMarkup(
      <QaModerationPanel
        questions={[{ ...question, state: "published", publishedAt: now }]}
        initialAnswers={{ q1: body }}
        onAnswer={() => {}}
      />,
    );
    expect(html).toContain("published");
    expect(buttons(html)).toContainEqual({ label: "Post Answer", disabled });
    if (body.includes("refund")) expect(html).toContain('data-lint-rule="conditional_incentive"');
  });

  it("leaves unavailable conversion and price metrics blank", () => {
    const html = renderToStaticMarkup(
      <CheckoutCroLiftDashboard
        report={{
          experimentId: "exp-1",
          controlVariantKey: "control",
          variants: [
            {
              variantKey: "control",
              sessions: 0,
              orders: 0,
              revenueCents: 0,
              completionRate: 0,
              revenuePerSessionCents: 0,
              aovCents: 0,
              liftVsControl: null,
            },
          ],
        }}
      />,
    );
    expect(html.match(/>—<\/td>/g)).toHaveLength(3);
    expect(html).not.toMatch(/0%|\$0/);
  });

  it("pairs both themes with the rating span and requires a person to use a draft", () => {
    const onUseDraft = vi.fn();
    const html = renderToStaticMarkup(
      <AiGovernancePanel
        summary={summary}
        draft={draft}
        onRegenerate={() => {}}
        onUseDraft={onUseDraft}
      />,
    );
    for (const text of [
      "37",
      "1–5",
      summary.summaryText,
      "Comfortable grip",
      "Chips easily",
      draft.draftBody,
      "Human approval required — never auto-posted or emailed",
      "Lint clean",
    ])
      expect(html).toContain(text);
    expect(buttons(html)).toContainEqual({ label: "Use Draft in Composer", disabled: false });
    expect(buttons(html)).toContainEqual({ label: "Regenerate Summary", disabled: false });
    expect(html).not.toContain("Send Reply");
    expect(onUseDraft).not.toHaveBeenCalled();
  });

  it("keeps flagged drafts out of the composer", () => {
    const flagged = {
      draftBody: "Our lawyer will be in touch.",
      lint: { clean: false, hits: [{ rule: "legal_threat", match: "lawyer" }] },
      requiresHumanApproval: true,
    } as const;
    const html = renderToStaticMarkup(<AiGovernancePanel draft={flagged} onUseDraft={() => {}} />);
    expect(html).toContain('data-lint-rule="legal_threat"');
    expect(buttons(html)).toContainEqual({ label: "Use Draft in Composer", disabled: true });
  });

  it("discloses equal rewards and displays coupon history without a rating control", () => {
    const html = renderToStaticMarkup(<IncentivesPanel program={program} issuances={[issuance]} />);
    for (const text of [
      "FTC 16 CFR 465 · Equal reward for all 1–5★ reviews",
      "Equal reward for all 1–5 star reviews · FTC 16 CFR 465 auto-disclosed",
      program.disclosureText,
      "15%",
      "30",
      issuance.couponCode,
    ])
      expect(html).toContain(text);
    expect(html).toMatch(/font-mono[^>]*>MUG-ABCD/);
    expect(html).not.toMatch(/minimum (?:star|rating)|minRating|<select|<input/i);
  });

  it("shows plan limits, entitlements and webhook topics without signing material", () => {
    const hook = {
      ...endpoint,
      url: endpoint.url + "?key=private-query",
      signingSecret: "never-display-this",
    };
    const html = renderToStaticMarkup(
      <IntegrationsAndBillingPanel
        billing={billing}
        endpoints={[hook]}
        onUpgrade={() => {}}
        onRemoveWebhook={() => {}}
      />,
    );
    for (const text of [
      "growth",
      "active",
      "750",
      "tabular-nums",
      endpoint.url,
      ...endpoint.topics,
    ])
      expect(html).toContain(text);
    expect(html).toMatch(/Checkout CRO/i);
    expect(html).not.toMatch(/never-display-this|private-query|signingSecret/);
    for (const label of ["Remove", "Upgrade"])
      expect(buttons(html)).toContainEqual({ label, disabled: false });
  });

  it("links each configured panel from the app shell", () => {
    const html = renderToStaticMarkup(
      <ReviewsAdminApp
        activeSection="qa"
        queueItems={[]}
        qa={{ questions: [question] }}
        ai={{ summary, draft }}
        incentives={{ program, issuances: [] }}
        integrations={{ billing, endpoints: [endpoint] }}
      />,
    );
    expect(html).toContain('data-ds-surface="app"');
    for (const id of ["qa", "ai", "incentives", "integrations"]) {
      expect(html).toContain(`id="${id}"`);
      expect(html).toContain(`href="#${id}"`);
    }
  });
});

describe("Embedded admin transport", () => {
  it("requests a fresh App Bridge token for every BFF call and fails closed on an empty one", async () => {
    const { calls, fetchImpl } = mockFetch([{ status: 200, body: [] }]);
    const getSessionToken = vi
      .fn()
      .mockResolvedValueOnce("first")
      .mockResolvedValueOnce("second")
      .mockResolvedValueOnce("   ");
    const client = createShopifyEmbeddedAdminClient({
      bffBaseUrl: "https://example.com/proxy/",
      getSessionToken,
      fetchImpl,
    });
    await client.listQaQueue();
    await client.listQaQueue();
    await expect(client.listQaQueue()).rejects.toThrow(/token/i);
    expect(calls.map((c) => c.headers.authorization)).toEqual(["Bearer first", "Bearer second"]);
    expect(calls[0]?.url).toBe("https://example.com/proxy/v1/admin/qa/questions");
  });

  it("allows local HTTP development and rejects insecure remote origins", async () => {
    const { calls, fetchImpl } = mockFetch([{ status: 200, body: [] }]);
    const options = { getSessionToken: async () => "local", fetchImpl };
    for (const bffBaseUrl of [
      "http://example.com",
      "http://localhost.example.com",
      "http://localhost@example.com",
      "javascript:void(0)",
    ]) {
      expect(() => createShopifyEmbeddedAdminClient({ ...options, bffBaseUrl })).toThrow();
    }
    await createShopifyEmbeddedAdminClient({
      ...options,
      bffBaseUrl: "http://localhost:3000",
    }).listQaQueue();
    expect(calls.map((c) => c.url)).toEqual(["http://localhost:3000/v1/admin/qa/questions"]);
  });

  it("uses encoded admin routes, preserves pagination and decodes the backend responses", async () => {
    const published = { ...question, state: "published", publishedAt: now };
    const answerInput = {
      body: "Yes, it is matte.",
      authorDisplayName: "Fieldwork Goods",
      leadOverride: false,
    };
    const answer = {
      id: "a1",
      body: answerInput.body,
      authorDisplayName: answerInput.authorDisplayName,
      authorKind: "merchant",
      createdAt: now,
    };
    const attributes = [
      { attributeKey: "finish", attributeLabel: "Finish", valueText: "Matte", numericScale: 4 },
    ];
    const webhookInput = { url: endpoint.url, topics: endpoint.topics, enabled: true };
    const created = { endpoint, signingSecret: "returned-once" };
    const plan = {
      planTier: "growth",
      billingInterval: "annual",
      returnUrl: "https://example.com/return",
    } as const;
    const checkout = { confirmationUrl: "https://example.com/confirm", subscription };
    const { calls, fetchImpl } = mockFetch(
      [
        [question],
        published,
        answer,
        attributes,
        summary,
        draft,
        program,
        program,
        { issuances: [issuance] },
        { endpoints: [endpoint] },
        created,
        { deleted: true },
        billing,
        checkout,
      ].map((body) => ({ status: 200, body })),
    );
    const baseUrl = "https://example.com";
    const client = createReviewsAdminClient({ baseUrl, fetchImpl });
    expect(
      await client.listQaQueue({ state: "pending", productId: "mug/1", limit: 10, offset: 0 }),
    ).toEqual([question]);
    expect(await client.moderateQuestion("q/1", "published")).toEqual(published);
    expect(await client.answerQuestion("q/1", answerInput)).toEqual(answer);
    expect(await client.setReviewAttributes("r/1", attributes)).toEqual(attributes);
    expect(await client.generateAiSummary("mug/1")).toEqual(summary);
    expect(await client.draftAiReply("r/1")).toEqual(draft);
    expect(await client.getIncentiveProgram()).toEqual(program);
    expect(await client.updateIncentiveProgram(programInput)).toEqual(program);
    expect(await client.listIncentiveIssuances({ limit: 3, offset: 0 })).toEqual([issuance]);
    expect(await client.listOutboundWebhooks()).toEqual([endpoint]);
    expect(await client.createOutboundWebhook(webhookInput)).toEqual(created);
    expect(await client.deleteOutboundWebhook("hook/1")).toEqual({ deleted: true });
    expect(await client.getBillingSubscription()).toEqual(billing);
    expect(await client.createBillingSubscription(plan)).toEqual(checkout);
    expect(
      calls.map(({ method, url, body }) => [method, url.replace(baseUrl + "/v1/admin/", ""), body]),
    ).toEqual([
      ["GET", "qa/questions?state=pending&productId=mug%2F1&limit=10&offset=0", undefined],
      ["POST", "qa/questions/q%2F1/moderate", { state: "published" }],
      ["POST", "qa/questions/q%2F1/answers", answerInput],
      ["PUT", "reviews/r%2F1/attributes", { attributes }],
      ["POST", "ai/products/mug%2F1/summary", undefined],
      ["POST", "ai/reviews/r%2F1/draft-reply", undefined],
      ["GET", "incentives/program", undefined],
      ["PUT", "incentives/program", programInput],
      ["GET", "incentives/issuances?limit=3&offset=0", undefined],
      ["GET", "outbound-webhooks", undefined],
      ["POST", "outbound-webhooks", webhookInput],
      ["DELETE", "outbound-webhooks/hook%2F1", undefined],
      ["GET", "billing/subscription", undefined],
      ["POST", "billing/subscribe", plan],
    ]);
  });

  it("renders distinguishable media previews and forwards media callbacks through ReviewsAdminApp and admin client", async () => {
    const clientForUrls = createReviewsAdminClient({ baseUrl: "https://bff.example.com/reviews" });
    const shellHtml = renderToStaticMarkup(
      <ReviewsAdminApp
        activeSection="moderation"
        queueItems={[
          {
            ...queueItem,
            review: {
              ...queueItem.review,
              media: [
                { id: "med-1", kind: "image", status: "pending", width: 24, height: 18 },
                { id: "med-2", kind: "video", status: "rejected", width: null, height: null },
              ],
            },
          },
        ]}
        getMediaPreviewUrl={(reviewId, mediaId) =>
          clientForUrls.getModerationMediaPreviewUrl(reviewId, mediaId)
        }
        onPreviewMedia={() => {}}
        onRejectMedia={() => {}}
        onRestoreMedia={() => {}}
      />,
    );
    expect(shellHtml).toContain('data-media-id="med-1"');
    expect(shellHtml).toContain('data-media-id="med-2"');
    expect(shellHtml).toContain("Attachment #1 · image · pending");
    expect(shellHtml).toContain("Attachment #2 · video · rejected");
    expect(shellHtml).toContain(
      '<img src="https://bff.example.com/reviews/v1/admin/moderation/items/rev-101/media/med-1" alt="Attachment #1 (med-1)"',
    );
    expect(shellHtml).toContain(
      '<video src="https://bff.example.com/reviews/v1/admin/moderation/items/rev-101/media/med-2"',
    );
    expect(shellHtml).not.toContain("★");

    // Callbacks forwarded through ReviewsAdminApp enable all media buttons (none stuck disabled).
    const mediaButtons = buttons(shellHtml).filter((b) =>
      ["Preview media", "Reject media", "Restore media"].includes(b.label),
    );
    expect(mediaButtons).toEqual([
      { label: "Preview media", disabled: false },
      { label: "Reject media", disabled: false },
      { label: "Preview media", disabled: false },
      { label: "Restore media", disabled: false },
    ]);

    const { calls, fetchImpl } = mockFetch([
      {
        status: 200,
        body: { id: "med-1", kind: "image", status: "rejected", width: 24, height: 18 },
      },
    ]);
    const client = createReviewsAdminClient({
      baseUrl: "https://example.com",
      fetchImpl,
      getHeaders: async () => ({ authorization: "Bearer tok" }),
    });
    expect(await client.moderateReviewMedia("rev/1", "med/1", "reject")).toEqual({
      id: "med-1",
      kind: "image",
      status: "rejected",
      width: 24,
      height: 18,
    });
    expect(calls[0]).toMatchObject({
      method: "POST",
      redirect: "error",
      url: "https://example.com/v1/admin/moderation/items/rev%2F1/media/med%2F1/decide",
      body: { action: "reject" },
    });

    // Authenticated binary preview helper sends auth headers to the admin preview route.
    const binaryCalls: Array<{
      url: string;
      auth: string | undefined;
      redirect: RequestRedirect | undefined;
    }> = [];
    const binaryClient = createReviewsAdminClient({
      baseUrl: "https://example.com",
      getHeaders: async () => ({ authorization: "Bearer preview-tok" }),
      fetchImpl: (async (url: string, init?: RequestInit) => {
        binaryCalls.push({
          url,
          auth: (init?.headers as Record<string, string> | undefined)?.authorization,
          redirect: init?.redirect,
        });
        return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      }) as unknown as typeof fetch,
    });
    const preview = await binaryClient.fetchModerationMediaPreview("rev/1", "med/1");
    expect(preview.contentType).toBe("image/png");
    expect([...preview.bytes]).toEqual([0x89, 0x50, 0x4e, 0x47]);
    expect(binaryCalls).toEqual([
      {
        url: "https://example.com/v1/admin/moderation/items/rev%2F1/media/med%2F1",
        auth: "Bearer preview-tok",
        redirect: "error",
      },
    ]);
  });
});

const everyPanel = {
  queueItems: [queueItem],
  qa: { questions: [question] },
  ai: { summary, draft },
  incentives: { program, issuances: [issuance] },
  integrations: { billing, endpoints: [endpoint] },
  replyTarget: { reviewId: "rev-101" },
  requestHealth: { byState: { sent: 42 }, byExitReason: {} },
  croReport: { experimentId: "exp-1", controlVariantKey: null, variants: [] },
  productGroups: [],
  profilePlan: {
    baseVersion: 3,
    planHash: "abcdef0123456789",
    changes: [{ op: "change" as const, path: "/x", before: 1, after: 2 }],
  },
};
const sectionIds = (html: string) => [...html.matchAll(/<section id="([^"]+)"/g)].map((m) => m[1]);
const gated = (extra: Partial<Parameters<typeof ReviewsAdminWorkspace>[0]>) =>
  buttons(renderToStaticMarkup(<ReviewsAdminWorkspace {...everyPanel} {...extra} />)).filter(
    (b) =>
      b.label === "Publish" || b.label.startsWith("Reject:") || b.label.includes("Apply Profile"),
  );

describe("Console Tier 1 workspace", () => {
  it("renders every section without an app shell around it", () => {
    const html = renderToStaticMarkup(<ReviewsAdminWorkspace {...everyPanel} />);
    expect(sectionIds(html)).toEqual([...ADMIN_SECTION_IDS]);
    expect(html).toMatch(
      /^<div class="space-y-6 p-6 tabular-nums" data-reviews-workspace="embedded">/,
    );
    expect(html).not.toMatch(/data-ds-surface|<nav|<aside|<main|href="#|Archway Reviews/);
  });

  it("forwards handlers to its panels", () => {
    const unwired = gated({});
    expect(unwired).toHaveLength(10);
    expect(unwired.every((b) => b.disabled)).toBe(true);
    const wired = gated({
      onPublish: () => {},
      onReject: () => {},
      onApplyProfile: () => {},
      qa: { questions: [question], onModerate: () => {} },
    });
    expect(wired).toHaveLength(10);
    expect(wired.some((b) => b.disabled)).toBe(false);
  });

  it("builds nav items for configured panels only, with the pending queue count", () => {
    const optional: readonly string[] = ["qa", "ai", "incentives", "integrations"];
    const base = buildReviewsAdminNavItems({ queueItems: [] });
    expect(base.map((item) => item.id)).toEqual(
      ADMIN_SECTION_IDS.filter((id) => !optional.includes(id)),
    );
    expect(base[0]).toEqual({
      id: "moderation",
      label: "Moderation Queue",
      href: "#moderation",
      count: 0,
    });

    const full = buildReviewsAdminNavItems({
      ...everyPanel,
      queueItems: [queueItem, queueItem, queueItem],
    });
    expect(full.map((item) => item.id)).toEqual([...ADMIN_SECTION_IDS]);
    expect(full.map((item) => item.href)).toEqual(ADMIN_SECTION_IDS.map((id) => `#${id}`));
    expect(full.map((item) => item.count)).toEqual([3, ...Array(11).fill(undefined)]);

    for (const key of ["qa", "ai", "incentives", "integrations"] as const) {
      const only = buildReviewsAdminNavItems({ queueItems: [], [key]: everyPanel[key] });
      expect(only.map((item) => item.id)).toEqual(
        ADMIN_SECTION_IDS.filter((id) => id === key || !optional.includes(id)),
      );
    }
  });

  it("wraps the same workspace and nav in the standalone app shell", () => {
    const app = renderToStaticMarkup(<ReviewsAdminApp activeSection="cro" {...everyPanel} />);
    expect(app).toContain('data-ds-surface="app"');
    expect(sectionIds(app)).toEqual([...ADMIN_SECTION_IDS]);
    expect(app.match(/data-reviews-workspace/g)).toHaveLength(1);
    for (const item of buildReviewsAdminNavItems(everyPanel)) {
      expect(app).toContain(`href="${item.href}"`);
    }
  });
});
