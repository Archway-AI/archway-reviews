import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ImportReport } from "../../../src/service/importers.ts";
import type {
  AdminModerationAlert,
  AdminOutboundWebhookDelivery,
  AdminSyndicationDelivery,
  ReviewsAdminClient,
} from "../src/client.ts";
import { resolveStudioLocation } from "../src/studio/routes.ts";
import { StudioProvider, type StudioRuntime } from "../src/studio/runtime.tsx";
import { SAMPLE_STORE, type StudioSession } from "../src/studio/session.ts";
import {
  ACTIVITY_FILTERS,
  ACTIVITY_RESOURCE_KEYS,
  ActivityLog,
  ActivityView,
  activityEmptyCopy,
  buildActivityEntries,
  filterActivityEntries,
  type ActivityFilter,
} from "../src/studio/views/ActivityView.tsx";
import {
  CATALOG_RESOURCE_KEYS,
  CatalogView,
  ChannelFeedCard,
  FeedTokenRevealContent,
  ImportDetailTables,
  detectImportFormat,
  feedPublicUrl,
  validateEndpointUrl,
} from "../src/studio/views/CatalogView.tsx";

const session: StudioSession = {
  storeName: SAMPLE_STORE.name,
  storeDomain: SAMPLE_STORE.domain,
  timezone: SAMPLE_STORE.timezone,
  stores: [SAMPLE_STORE],
  peerApps: [],
  consoleUrl: null,
  mode: "sample",
  embedded: false,
  shopifyEmbedded: false,
  shopifyApiKey: null,
  operator: { name: "Sam Rivera", initials: "SR" },
  publicKey: null,
  publicApiUrl: "https://reviews.fieldworkgoods.example.com",
  widgetApiUrl: null,
  playgroundUrl: null,
  oidc: null,
  checkoutAllowedOrigins: ["https://reviews.your-store.com"],
  customerAccountAllowedOrigins: ["https://reviews.your-store.com"],
  authMode: "none",
  signedIn: false,
  billingEnabled: true,
  brandName: "Archway Reviews",
  supportUrl: null,
  archwayIntegrationsEnabled: true,
};

function runtime(route: "catalog" | "activity", tab: string | null = null): StudioRuntime {
  return {
    client: new Proxy({}, { get: () => () => Promise.resolve(undefined) }) as ReviewsAdminClient,
    session,
    location: { route, tab, focus: false, embedded: false },
    navigate: () => undefined,
    setTab: () => undefined,
    setFocus: () => undefined,
    notify: () => undefined,
    confirmedSteps: new Set(),
    setStepConfirmed: () => undefined,
    revision: 0,
    invalidate: () => undefined,
  };
}

function render(
  node: React.ReactNode,
  preload: ReadonlyMap<string, unknown> = new Map(),
  route: "catalog" | "activity" = "activity",
  tab: string | null = null,
) {
  return renderToStaticMarkup(
    <StudioProvider runtime={runtime(route, tab)} preload={preload}>
      {node}
    </StudioProvider>,
  );
}

const alertOld = {
  id: "alert-1",
  kind: "decision_sla",
  reviewId: "review-1",
  revisionN: 1,
  subjectKind: "product",
  productId: "sku-pour-over-kettle",
  triggeredAt: new Date("2026-03-01T10:00:00Z"),
} as unknown as AdminModerationAlert;

const webhookMid: AdminOutboundWebhookDelivery = {
  id: "wh-1",
  endpointId: "ep-1",
  eventId: "evt-1",
  topic: "moderation.sla_breached",
  status: "delivered",
  attempts: 1,
  nextAttemptAt: new Date("2026-03-02T10:00:00Z"),
  lastStatusCode: 200,
  lastError: null,
  createdAt: new Date("2026-03-02T09:59:00Z"),
  deliveredAt: new Date("2026-03-02T10:00:00Z"),
};

const syndicationNew: AdminSyndicationDelivery = {
  id: "sd-1",
  targetId: "target-1",
  batchKey: "manual-2026-03-03",
  status: "dead_letter",
  reviewCount: 12,
  payloadSha256: "a".repeat(64),
  payloadBytes: 2048,
  attempts: 6,
  nextAttemptAt: new Date("2026-03-03T10:00:00Z"),
  lastHttpStatus: 500,
  lastError: "Partner returned an error",
  createdAt: new Date("2026-03-03T09:00:00Z"),
  deliveredAt: null,
};

const preload = new Map<string, unknown>([
  [ACTIVITY_RESOURCE_KEYS.alerts, [alertOld]],
  [ACTIVITY_RESOURCE_KEYS.webhooks, [webhookMid]],
  [ACTIVITY_RESOURCE_KEYS.syndication, [syndicationNew]],
]);

describe("buildActivityEntries", () => {
  const entries = buildActivityEntries([alertOld], [webhookMid], [syndicationNew]);

  it("sorts newest first and tags each kind", () => {
    expect(entries.map((entry) => entry.kind)).toEqual(["syndication", "webhook", "alert"]);
    expect(entries.every((entry) => entry.at instanceof Date)).toBe(true);
  });

  it("returns an empty list for no sources", () => {
    expect(buildActivityEntries([], [], [])).toEqual([]);
  });

  it("filters by kind", () => {
    const filters: ActivityFilter[] = ["all", "alert", "webhook", "syndication"];
    expect(filters.map((filter) => filterActivityEntries(entries, filter).length)).toEqual([
      3, 1, 1, 1,
    ]);
    expect(ACTIVITY_FILTERS.map((option) => option.label)).toEqual([
      "All",
      "Imports",
      "Review reminders",
      "Events sent",
      "Shared review deliveries",
    ]);
  });
});

describe("ActivityLog markup", () => {
  it("shows plain titles, status badges and store-timezone times", () => {
    const html = render(
      <ActivityLog
        entries={buildActivityEntries([alertOld], [webhookMid], [syndicationNew])}
        filter="all"
        onFilter={() => undefined}
      />,
    );
    expect(html).toContain("Decision overdue for a review");
    expect(html).toContain("Retail delivery failed");
    expect(html).toContain("A decision is late, sent to your address");
    expect(html).toContain("3\u00a0Mar");
    expect(html).toContain('aria-pressed="true"');
    expect(html).not.toContain("Delivery details");
    expect(html).toContain("Delivery ID");
    expect(html).toContain("attempt");
    expect(html.match(/For developers/g)?.length ?? 0).toBeLessThanOrEqual(1);
  });

  it.each([
    ["all", "No activity yet."],
    ["alert", "No moderation alerts yet."],
    ["webhook", "No webhook deliveries yet."],
    ["syndication", "No syndication deliveries yet."],
  ] as const)("shows the honest empty state for %s", (filter, copy) => {
    expect(activityEmptyCopy(filter)).toBe(copy);
    expect(
      render(<ActivityLog entries={[]} filter={filter} onFilter={() => undefined} />),
    ).toContain(copy);
  });

  it("keeps the other sources and shows an inline error for the one that failed", () => {
    const html = render(
      <ActivityLog
        entries={buildActivityEntries([], [webhookMid], [])}
        filter="all"
        onFilter={() => undefined}
        errors={[
          { kind: "syndication", copy: { title: "x", description: "Try again in a moment." } },
        ]}
      />,
    );
    expect(html).toContain("Shared review deliveries could not load.");
    expect(html).toContain("A decision is late, sent to your address");
  });

  it("never renders a rating or star", () => {
    const html = render(<ActivityView />, preload);
    expect(html).toContain("Decision overdue for a review");
    expect(html.toLowerCase()).not.toMatch(/star|rating/);
    expect(html).not.toContain("@archway-ai/");
  });
});

describe("catalog view", () => {
  const report: ImportReport = {
    batchId: "batch-1",
    source: "import_judgeme",
    counts: {
      total: 5,
      created: 2,
      publishedOnImport: 1,
      queuedForModeration: 1,
      merged: 0,
      remoderationOpened: 0,
      tombstoneSkipped: 0,
      unmapped: 1,
      conflicts: 1,
    },
    unmapped: [{ rowIndex: 2, reason: "unknown_product" }],
    conflicts: [{ rowIndex: 4, reason: "duplicate_external_id" }],
    rejectedMediaUrls: ["http://cdn.example.test/insecure.jpg"],
  };

  it("renders detail rows for unmapped, conflicts and rejected URLs", () => {
    const html = render(<ImportDetailTables report={report} />, new Map(), "catalog");
    expect(html).toContain('data-import-table="unmapped"');
    expect(html).toContain("unknown_product");
    expect(html).toContain('data-import-table="conflicts"');
    expect(html).toContain("duplicate_external_id");
    expect(html).toContain('data-import-table="rejected"');
    expect(html).toContain("http://cdn.example.test/insecure.jpg");
  });

  it("omits tables with no rows", () => {
    const html = render(
      <ImportDetailTables
        report={{ ...report, unmapped: [], conflicts: [], rejectedMediaUrls: [] }}
      />,
      new Map(),
      "catalog",
    );
    expect(html).not.toContain("data-import-table");
  });

  it("reveals the full feed URL once with the one-time warning", () => {
    const url = feedPublicUrl(session.publicApiUrl, {
      channel: "google_v2_4",
      token: "tok",
      path: "/v1/feeds/google_v2_4/tok.xml",
    });
    expect(url).toBe("https://reviews.fieldworkgoods.example.com/v1/feeds/google_v2_4/tok.xml");
    const html = render(
      <FeedTokenRevealContent channel="google_v2_4" url={url} />,
      new Map(),
      "catalog",
    );
    expect(html).toContain(url);
    expect(html).toContain(
      "Copy this now. For your security it won&#x27;t be shown again. The previous link keeps working for 7 days while you update your channel, then expires automatically.",
    );
  });

  it("falls back to the path alone without a public URL", () => {
    expect(
      feedPublicUrl(null, { channel: "meta_commerce", token: "t", path: "/v1/feeds/meta/t" }),
    ).toBe("/v1/feeds/meta/t");
  });

  it("validates endpoints as https only", () => {
    expect(validateEndpointUrl("http://partner.example.com")).toMatch(/https/);
    expect(validateEndpointUrl("not a url")).not.toBeNull();
    expect(validateEndpointUrl("https://partner.example.com/reviews")).toBeNull();
  });

  it("shows feed status in the store timezone", () => {
    const html = render(
      <ChannelFeedCard
        channel="tiktok_shop"
        status={{
          configured: true,
          lastRotatedAt: new Date("2026-03-03T18:00:00Z"),
          publishedReviewCount: 42,
        }}
        pull={{
          channel: "tiktok_shop",
          pullCount: 1,
          reviewsLastPull: 42,
          lastPulledAt: new Date("2026-03-03T18:00:00Z"),
        }}
        rotating={false}
        onRotate={() => undefined}
      />,
      new Map(),
      "catalog",
    );
    expect(html).toContain("TikTok Shop");
    expect(html).toContain("Set up");
    expect(html).toContain("3\u00a0Mar");
    expect(html).toContain("12:00");
    expect(html).toContain("New link");
  });

  it("renders every tab without exposing the package scope", () => {
    const data = new Map<string, unknown>([
      [CATALOG_RESOURCE_KEYS.productGroups, []],
      [CATALOG_RESOURCE_KEYS.incomingShares, []],
      [
        CATALOG_RESOURCE_KEYS.feedStatus,
        Object.fromEntries(
          ["google_v2_4", "meta_commerce", "tiktok_shop", "retail_syndication"].map((channel) => [
            channel,
            { configured: false, lastRotatedAt: null, publishedReviewCount: 0 },
          ]),
        ),
      ],
      [CATALOG_RESOURCE_KEYS.syndicationTargets, []],
      [CATALOG_RESOURCE_KEYS.syndicationDeliveries, []],
      [
        CATALOG_RESOURCE_KEYS.gsrEligibility,
        {
          eligible: false,
          reviewCount12m: 3,
          averageRating: null,
          issues: ["insufficient_reviews:3<100"],
        },
      ],
    ]);
    for (const tab of ["importers", "groups", "syndication"]) {
      const html = render(<CatalogView />, data, "catalog", tab);
      expect(html).not.toContain("@archway-ai/");
      expect(html).not.toContain("<script");
    }
    const feeds = render(<CatalogView />, data, "catalog", "syndication");
    expect(feeds).toContain("Google store rating");
    expect(feeds).toContain("Not yet eligible");
    expect(feeds).toContain("Send due deliveries");
    expect(feeds).toContain("Add partner");
    expect(feeds).toContain("Send reviews now");
    expect(feeds).toContain("Shop app");
    expect(feeds).not.toContain("Ingest Shop reviews");
    expect(feeds).toContain("Open");
    expect(feeds).not.toContain("Confirm product sync");
    expect(resolveStudioLocation("/catalog", "?tab=syndication").tab).toBe("syndication");
  });

  it("renders a SelectField format dropdown, file dropzone, and collapsed paste toggle on Import", () => {
    const html = render(<CatalogView />, new Map(), "catalog", "importers");
    expect(html).toContain('data-import-format-select=""');
    expect(html).not.toContain("Supported formats");
    expect(html).not.toContain("data-format=");
    expect(html).toContain('data-import-dropzone=""');
    expect(html).toContain("Paste instead");
    expect(html).not.toContain("<textarea");
    expect(html).toContain(
      "Check ratings, dates and publication status in the source file before importing.",
    );
  });

  it("auto-detects supported CSV and XML review exports from headers without guessing", () => {
    expect(detectImportFormat('<?xml version="1.0"?><reviews></reviews>', "export.xml")).toBe(
      "powerreviews_xml",
    );
    expect(
      detectImportFormat(
        "title,body,rating,review_date,reviewer_name,reviewer_email,product_id,picture_urls\n",
      ),
    ).toBe("judgeme");
    expect(
      detectImportFormat("reviewId,productId,rating,title,body,dateCreated,isVerifiedBuyer\n"),
    ).toBe("okendo");
    expect(detectImportFormat("review_id,consumer_name,consumer_email,stars,text\n")).toBe(
      "trustpilot",
    );
    expect(detectImportFormat("review_id,page_id,headline,comments,rating\n")).toBe(
      "powerreviews_csv",
    );
    expect(detectImportFormat("review_score,review_title,review_content,display_name\n")).toBe(
      "yotpo",
    );
    expect(detectImportFormat("id,status,rating,email,img,nickname,review,productId\n")).toBe(
      "loox",
    );
    expect(
      detectImportFormat("id,state,customer_name,customer_email,rating,body,merchant_reply\n"),
    ).toBe("junip");
    expect(detectImportFormat("id,product_id,rating,content,author,email,public_reply\n")).toBe(
      "klaviyo",
    );
    expect(detectImportFormat("store_review_id,rating,comments,date_created\n")).toBe("reviewsio");
    expect(detectImportFormat("Name,Rating,Review,Email,Date,Branch,Order ID\n")).toBe("reviewsio");
    expect(detectImportFormat("app_key,Review ID,Review Score,Review Title,Review Content\n")).toBe(
      "yotpo",
    );
    expect(detectImportFormat("rating,body\n5,Great\n")).toBeUndefined();
  });
});
