import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  BlindModerationQueuePanel,
  CheckoutCroLiftDashboard,
  ImporterReportPanel,
  ProfileConfigDiffPanel,
  RequestHealthCard,
  ReviewsAdminApp,
} from "../src/index.tsx";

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
});
