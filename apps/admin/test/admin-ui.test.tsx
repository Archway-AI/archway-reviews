import { renderToStaticMarkup } from "react-dom/server";
import { REJECTION_REASONS } from "../../../src/domain/reasons.ts";
import { describe, expect, it } from "vitest";
import {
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
  SyndicationFeedsPanel,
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
    label: m[2]!.replaceAll("<!-- -->", ""),
    disabled: /\sdisabled(=|\s|$)/.test(m[1]!),
  }));

interface RecordedCall {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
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
      buttons(html).find((b) => b.label.includes("Apply Profile"))!;
    expect(applyButton(renderToStaticMarkup(<ProfileConfigDiffPanel {...plan} />)).disabled).toBe(
      true,
    );
    expect(
      applyButton(renderToStaticMarkup(<ProfileConfigDiffPanel {...plan} onApply={() => {}} />))
        .disabled,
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
    expect(groups).toContain("0 cross-store shares");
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
