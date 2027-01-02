import type { ReviewAnalytics } from "../../../src/domain/analytics.ts";
import { describe, expect, it } from "vitest";
import {
  createReviewsAdminClient,
  ReviewsAdminApiError,
  type AdminDecidedReview,
  type AdminDecidedReviewPage,
  type AdminDecisionRecord,
  type CustomQuestion,
  type AdminModerationAlert,
  type AdminOutboundWebhookDelivery,
  type AdminOutboundWebhookEndpoint,
  type AdminProductGroupShare,
  type AdminSyndicationDelivery,
  type AdminSyndicationTarget,
  type ReviewsAdminClient,
} from "../src/client.ts";
import { displayEvidence, MAX_EVIDENCE_DISPLAY_CHARS } from "../../../src/domain/reasons.ts";
import { DEFAULT_REVIEWS_PROFILE } from "../../../src/domain/reviews-profile.ts";
import { setupStatus } from "./setup-fixture.ts";

const ANALYTICS: ReviewAnalytics = {
  range: "12m",
  sinceAt: new Date("2026-01-01T00:00:00.000Z"),
  unit: "month",
  received: { count: 3, previous: null },
  published: { count: 2, average: 4.5, previousAverage: null, verified: 1, stars: [0, 0, 0, 1, 1] },
  overall: { count: 2, average: 4.5 },
  requests: { sent: 0, reviewed: 0, previousSent: 0 },
  timeline: [{ startAt: new Date("2026-01-01T00:00:00.000Z"), count: 3 }],
  undated: 0,
  sources: [{ source: "import_judgeme", count: 2, average: 4.5 }],
  topProducts: [{ productId: "p-1", productName: "Mug", count: 2, average: 4.5 }],
};

const BASE = "https://reviews.example.test";
const ID = "rev/1 a";
const ID_SEG = "rev%2F1%20a";
const ID_QUERY = "rev%2F1+a";
const ISO = "2026-03-04T05:06:07.000Z";
const REDACTED_GROUP = {
  total: 0,
  decided: 0,
  publishedShare: null,
  autoPublishShare: null,
  medianDecisionMs: null,
};
const INTEGRITY = {
  low: REDACTED_GROUP,
  high: REDACTED_GROUP,
  gaps: { publishedShare: null, autoPublishShare: null, medianDecisionMs: null },
  sampleRecommended: false,
  reasons: [],
  countsRedacted: true,
};
const DATE = new Date(ISO);

type Out<K extends keyof ReviewsAdminClient> = NonNullable<
  Awaited<ReturnType<ReviewsAdminClient[K]>>
>;
/** The body the backend sends for `value`: `JSON.stringify`, exactly as `jsonResponse` does. */
const wire = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

interface Recorded {
  readonly method: string;
  readonly url: string;
  readonly body: unknown;
}

function harness(status: number, payload: unknown) {
  const calls: Recorded[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const raw = init?.body;
    calls.push({
      method: init?.method ?? "GET",
      url: String(input),
      body: typeof raw === "string" ? JSON.parse(raw) : undefined,
    });
    return new Response(status === 204 ? null : JSON.stringify(payload), {
      status,
      headers: { "content-type": "application/json" },
    });
  };
  return { calls, client: createReviewsAdminClient({ baseUrl: BASE, fetchImpl }) };
}

it.each(["exportReviewRows", "exportReviewRatings"] as const)(
  "caps %s before parsing and cancels overlong streams",
  async (name) => {
    const limit = 1536 * 1024;
    const run = (n: number) =>
      createReviewsAdminClient({
        baseUrl: BASE,
        fetchImpl: async () => new Response("[]".padEnd(n)),
      })[name]();
    await expect(run(limit)).resolves.toEqual([]);
    await expect(run(limit + 1)).rejects.toMatchObject({ status: 413 });
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode("[]"));
        c.enqueue(new Uint8Array(limit).fill(32));
      },
      cancel() {
        cancelled = true;
      },
    });
    const client = createReviewsAdminClient({
      baseUrl: BASE,
      fetchImpl: async () => new Response(body),
    });
    await expect(client[name]()).rejects.toMatchObject({ status: 413 });
    expect(cancelled).toBe(true);
  },
);

it.each(["stalled", "rejected"])(
  "reports an oversized export even when cancellation is %s",
  async (mode) => {
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array(1536 * 1024 + 1));
      },
      cancel() {
        return mode === "stalled"
          ? new Promise<void>(() => {})
          : Promise.reject(new Error("closed upstream"));
      },
    });
    const client = createReviewsAdminClient({
      baseUrl: BASE,
      fetchImpl: async () => new Response(body),
    });
    await expect(client.exportReviewRows()).rejects.toMatchObject({ status: 413 });
  },
  2000,
);

function csvHarness(status: number, text: string, contentType = "text/csv") {
  const calls: { url: string; method: string; accept: string | undefined }[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      accept: (init?.headers as Record<string, string> | undefined)?.accept,
    });
    return new Response(text, { status, headers: { "content-type": contentType } });
  };
  return { calls, client: createReviewsAdminClient({ baseUrl: BASE, fetchImpl }) };
}

const exportParams = (url: string) =>
  [...new URL(url).searchParams].filter(([key]) => key !== "export");

describe("exportReviewsCsv", () => {
  const CSV = 'review_id,rating,body\r\nr1,5,"Great, really"\r\n';
  it("asks for text/csv with the JSON export's filters and returns the text untouched", async () => {
    const { calls, client } = csvHarness(200, CSV);
    await expect(
      client.exportReviewsCsv({ state: "published", rating: 5, productId: "p/1", search: "mug" }),
    ).resolves.toBe(CSV);
    expect(calls).toEqual([
      {
        method: "GET",
        url: `${BASE}/v1/admin/reviews?export=csv&state=published&productId=p%2F1&rating=5&search=mug`,
        accept: "text/csv",
      },
    ]);
  });

  it("sends the same filters as the JSON export, after export=csv", async () => {
    const filters = { state: "rejected", from: "2026-01-01", buyer: "verified" } as const;
    const csv = csvHarness(200, CSV);
    await csv.client.exportReviewsCsv(filters);
    const json = harness(200, []);
    await json.client.exportReviewRows(filters);
    expect(exportParams(csv.calls[0]!.url)).toEqual(exportParams(json.calls[0]!.url));
    expect(new URL(csv.calls[0]!.url).searchParams.get("export")).toBe("csv");
  });

  it("maps a failed export to the API error, including the nested code", async () => {
    const error = await csvHarness(
      403,
      JSON.stringify({ error: "actor_not_allowed" }),
      "application/json",
    )
      .client.exportReviewsCsv()
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ReviewsAdminApiError);
    expect(error).toMatchObject({ status: 403, code: "actor_not_allowed" });
  });

  it("rejects an empty success and returns a file past 16 MiB whole", async () => {
    await expect(csvHarness(200, "").client.exportReviewsCsv()).rejects.toMatchObject({
      status: 200,
      code: "invalid_response",
    });
    const large = CSV + "r2,4,ok\r\n".repeat(Math.ceil((17 * 1024 * 1024) / 9));
    const huge = createReviewsAdminClient({
      baseUrl: BASE,
      fetchImpl: async () => new Response(large, { headers: { "content-type": "text/csv" } }),
    });
    await expect(huge.exportReviewsCsv()).resolves.toBe(large);
  });

  it("sends the same auth headers as the JSON calls", async () => {
    let seen: Record<string, string> = {};
    const client = createReviewsAdminClient({
      baseUrl: BASE,
      getHeaders: () => ({ authorization: "Bearer test-token" }),
      fetchImpl: async (_input, init) => {
        seen = init?.headers as Record<string, string>;
        return new Response(CSV);
      },
    });
    await client.exportReviewsCsv();
    expect(seen).toMatchObject({ authorization: "Bearer test-token", accept: "text/csv" });
  });
});

describe("GDPR data request exports", () => {
  const summary = {
    id: "9b1f6f3e-1c2d-4e5f-8a9b-0c1d2e3f4a5b",
    tenantId: "t1",
    shopifyDataRequestId: "9100200",
    reviewCount: 3,
    questionCount: 1,
    samplingCount: 0,
    createdAt: "2026-12-30T10:00:00.000Z",
    expiresAt: "2027-01-29T10:00:00.000Z",
  };

  it("lists a page with its cursor and sends limit and cursor", async () => {
    const { calls, client } = harness(200, { exports: [summary], nextCursor: "c2" });
    const page = await client.listDataRequestExports({ limit: 20, cursor: "c1" });
    expect(calls[0]).toMatchObject({
      method: "GET",
      url: `${BASE}/v1/admin/privacy/data-requests?limit=20&cursor=c1`,
    });
    expect(page.nextCursor).toBe("c2");
    expect(page.exports).toEqual([
      {
        id: summary.id,
        shopifyDataRequestId: "9100200",
        reviewCount: 3,
        questionCount: 1,
        samplingCount: 0,
        createdAt: new Date(summary.createdAt),
        expiresAt: new Date(summary.expiresAt),
      },
    ]);
  });

  it("reads an API that does not page as a single last page", async () => {
    const { calls, client } = harness(200, { exports: [summary] });
    const page = await client.listDataRequestExports();
    expect(calls[0]?.url).toBe(`${BASE}/v1/admin/privacy/data-requests`);
    expect(page).toMatchObject({ nextCursor: null });
    expect(page.exports).toHaveLength(1);
    await expect(
      harness(200, { exports: [{ ...summary, reviewCount: -1 }] }).client.listDataRequestExports(),
    ).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("returns one export's JSON text exactly as the API sent it", async () => {
    const payload = '{"customer":{"email":"b@example.com"},"createdAt":"2026-12-30T10:00:00Z"}';
    const { calls, client } = csvHarness(200, payload, "application/json");
    await expect(client.getDataRequestExport("a/b")).resolves.toBe(payload);
    expect(calls[0]).toEqual({
      method: "GET",
      url: `${BASE}/v1/admin/privacy/data-requests/a%2Fb`,
      accept: "application/json",
    });
    await expect(
      csvHarness(200, "not json", "application/json").client.getDataRequestExport("x"),
    ).rejects.toMatchObject({ code: "invalid_response" });
    await expect(
      csvHarness(
        403,
        '{"error":"actor_not_allowed"}',
        "application/json",
      ).client.getDataRequestExport("x"),
    ).rejects.toMatchObject({ status: 403, code: "actor_not_allowed" });
  });
});

describe("runOrderBackfill", () => {
  const result = { ordersScanned: 250, ordersStored: 240, requestsScheduled: 0, nextCursor: "n" };

  it("sends lookbackDays only for schedule_requests, and the cursor when continuing", async () => {
    const { calls, client } = harness(200, result);
    await client.runOrderBackfill({ mode: "evidence_only", lookbackDays: 30 });
    await client.runOrderBackfill({ mode: "schedule_requests", lookbackDays: 30, cursor: "n" });
    expect(calls).toEqual([
      { method: "POST", url: `${BASE}/v1/admin/orders/backfill`, body: { mode: "evidence_only" } },
      {
        method: "POST",
        url: `${BASE}/v1/admin/orders/backfill`,
        body: { mode: "schedule_requests", lookbackDays: 30, cursor: "n" },
      },
    ]);
  });

  it("accepts windowTruncated and a finished window", async () => {
    await expect(
      harness(200, { ...result, nextCursor: null, windowTruncated: true }).client.runOrderBackfill({
        mode: "evidence_only",
      }),
    ).resolves.toEqual({ ...result, nextCursor: null, windowTruncated: true });
    await expect(
      harness(200, { ...result, ordersStored: "many" }).client.runOrderBackfill({
        mode: "evidence_only",
      }),
    ).rejects.toMatchObject({ code: "invalid_response" });
  });
});

describe("saveSmsCredentials", () => {
  it("puts the Twilio account and sender numbers", async () => {
    const input = {
      provider: "twilio",
      accountSid: `AC${"1".repeat(32)}`,
      authToken: null,
      senderNumbers: ["+15555550100"],
    } as const;
    const { calls, client } = harness(200, { provider: "twilio", configured: true });
    await expect(client.saveSmsCredentials(input)).resolves.toEqual({
      provider: "twilio",
      configured: true,
    });
    expect(calls[0]).toEqual({
      method: "PUT",
      url: `${BASE}/v1/admin/sms/credentials`,
      body: input,
    });
    await expect(harness(204, null).client.saveSmsCredentials(input)).resolves.toBeNull();
  });
});

describe("sendManualReviewRequest", () => {
  const input = { to: "buyer@example.com", productId: "p-1" };

  it("sends only the fields given", async () => {
    const { calls, client } = harness(200, { requestId: "req-1", status: "queued", queued: true });
    await client.sendManualReviewRequest(input);
    expect(calls[0]!.body).toEqual(input);
  });

  it.each([
    ["no request id", { status: "queued", queued: true }],
    ["a blank status", { requestId: "req-1", status: "", queued: true }],
    ["a non-boolean queued", { requestId: "req-1", status: "queued", queued: "yes" }],
  ])("rejects a response with %s", async (_name, body) => {
    expect(await failure((c) => c.sendManualReviewRequest(input), 200, body)).toMatchObject(
      invalid,
    );
  });

  it("returns a refusal the API reports as a normal answer", async () => {
    const refusal = { requestId: "req-2", status: "suppressed", queued: false };
    await expect(harness(200, refusal).client.sendManualReviewRequest(input)).resolves.toEqual(
      refusal,
    );
  });

  it("maps API errors to ReviewsAdminApiError", async () => {
    expect(
      await failure((c) => c.sendManualReviewRequest(input), 400, { error: "invalid_command" }),
    ).toMatchObject({ status: 400, code: "invalid_command" });
  });
});

async function failure(
  run: (c: ReviewsAdminClient) => Promise<unknown>,
  status: number,
  body: unknown,
) {
  return run(harness(status, body).client).catch((e: unknown) => e);
}

interface Row {
  readonly name: string;
  readonly run: (c: ReviewsAdminClient) => Promise<unknown>;
  readonly method: string;
  readonly path: string;
  readonly body?: unknown;
  /** What the backend sends. */
  readonly respond: unknown;
  /** What the client returns after unwrapping; defaults to `respond`. */
  readonly result?: unknown;
}

const FLAG = { id: "f1", check: "profanity", span: null, status: "open" } as const;
const moderationItem = (at: string | Date) => ({
  review: {
    id: "r",
    subjectKind: "product",
    productId: "p1",
    authorDisplayName: null,
    state: "pending",
    submittedAt: at,
    pending: {
      n: 1,
      title: null,
      body: "Great",
      submittedAt: at,
      screening: "clean",
      flags: [FLAG],
    },
    media: [{ id: "m1", kind: "image", status: "pending", width: 640, height: 480 }],
  },
  published: null,
});
const DECISION: AdminDecisionRecord = {
  id: "d1",
  reviewId: "r1",
  revisionN: 1,
  scope: "review",
  action: "publish",
  reason: null,
  evidence: null,
  actor: { kind: "person", id: "person-lead", role: "lead", rule: null, policyVersion: null },
  stateBefore: "pending",
  stateAfter: "published",
  revertsDecisionId: null,
  commandId: "cmd-1",
  at: DATE,
};
const DECISION_SUMMARY = {
  id: "d1",
  kind: "publish",
  reason: null,
  at: DATE,
  actorRole: "lead",
} as const;
const DECIDED_ITEM: AdminDecidedReviewPage["items"][number] = {
  id: "r1",
  subjectKind: "product",
  productId: "p1",
  authorDisplayName: null,
  state: "published",
  verifiedBuyer: true,
  affiliation: "none",
  incentiveDisclosed: false,
  submittedAt: DATE,
  revisionN: 1,
  rating: 5,
  title: null,
  body: "Great",
  decision: DECISION_SUMMARY,
  replyCount: 0,
  mediaCount: 0,
  attributes: [],
  flags: [FLAG],
};
const DECIDED_DETAIL: AdminDecidedReview = {
  id: "r1",
  state: "published",
  revision: { n: 1, title: null, body: "Great", rating: 5 },
  decision: DECISION,
  flags: [FLAG],
  replyCount: 0,
};
const ALERT: AdminModerationAlert = {
  id: "a1",
  kind: "decision_sla",
  reviewId: "r1",
  revisionN: 1,
  subjectKind: "product",
  productId: "p1",
  screening: "clean",
  flagChecks: [],
  submittedAt: DATE,
  dueAt: DATE,
  deadlineAt: DATE,
  decisionSlaHours: 48,
  deadlineDays: 14,
  policyVersion: 1,
  triggeredAt: DATE,
  active: true,
};
const GROUP: Out<"addProductGroupMember"> = {
  id: "g1",
  groupKey: "g",
  scope: "sku_family",
  title: "G",
  productIds: ["p1"],
  createdAt: DATE,
  updatedAt: DATE,
};
const SHARE: AdminProductGroupShare = {
  id: "s1",
  ownerTenantId: "owner",
  groupId: "g1",
  targetTenantId: "tt",
  targetProductId: "tp",
  status: "pending",
  acceptedAt: null,
  revokedAt: null,
  createdAt: DATE,
};
const TARGET: AdminSyndicationTarget = {
  id: "t1",
  partner: "walmart",
  channel: "retail_syndication",
  transport: "https_push",
  endpointUrl: "https://partner.example/hook",
  partnerAccountId: null,
  authHeaderName: "authorization",
  hasCredential: false,
  sftp: null,
  enabled: true,
  createdAt: DATE,
  updatedAt: DATE,
};
const SYNDICATION_DELIVERY: AdminSyndicationDelivery = {
  id: "d1",
  targetId: "t1",
  batchKey: "b1",
  status: "pending",
  reviewCount: 2,
  payloadSha256: "ab",
  payloadBytes: 120,
  attempts: 0,
  nextAttemptAt: DATE,
  lastHttpStatus: null,
  lastError: null,
  createdAt: DATE,
  deliveredAt: null,
};
const WEBHOOK_DELIVERY: AdminOutboundWebhookDelivery = {
  id: "wd1",
  endpointId: "e1",
  eventId: "ev1",
  topic: "review.published",
  status: "pending",
  attempts: 0,
  nextAttemptAt: DATE,
  lastStatusCode: null,
  lastError: null,
  createdAt: DATE,
  deliveredAt: null,
};
const QUESTION: CustomQuestion = {
  id: "cq-1",
  kind: "scale_1_5",
  attributeKey: "fit",
  label: "Fit",
  helpText: "How did it fit?",
  required: false,
  enabled: true,
  sortOrder: 0,
  scope: "store",
  productIds: [],
  createdAt: DATE,
  updatedAt: DATE,
  lowLabel: "Runs Small",
  midLabel: "True to Size",
  highLabel: "Runs Large",
};
const WEBHOOK_ENDPOINT: AdminOutboundWebhookEndpoint = {
  id: "e1",
  url: "https://hooks.example/reviews",
  topics: ["review.published"],
  enabled: true,
  createdAt: DATE,
  updatedAt: DATE,
};
const FEED = { configured: true, lastRotatedAt: DATE, publishedReviewCount: 3 };
const FEEDS: Out<"listFeedStatus"> = {
  google_v2_4: FEED,
  meta_commerce: FEED,
  tiktok_shop: { configured: false, lastRotatedAt: null, publishedReviewCount: 3 },
  retail_syndication: FEED,
};
const SHA = "a".repeat(64);
const CONFIG_DOC = {
  schema: "archway.reviews.config.v1",
  schema_version: "1",
  content_sha256: SHA,
  resources: {},
};
const CONFIG_VALIDATION: Out<"validateConfigV1"> = {
  valid: true,
  adapted_from: null,
  issues: [],
  warnings: [{ path: "resources", code: "W", message: "m" }],
  canonical: null,
  revision: null,
  content_sha256: null,
  specified_sections: ["widgets"],
};
const CONFIG_PLAN = {
  schema: "archway.reviews.config.v1",
  schema_version: "1",
  adapted_from: null,
  base_revision: "cfg_0123456789abcdef",
  desired_revision: "cfg_fedcba9876543210",
  plan_hash: "sha256:x",
  prune: true,
  in_sync: false,
  has_changes: true,
  summary: { create: 0, update: 1, delete: 0, unchanged: 3 },
  risk: { level: "low", reasons: [] },
  operations: [{ resource: "widgets", action: "update", before: { a: 1 }, after: { a: 2 } }],
  unmanaged: [],
  desired: CONFIG_DOC,
  effective_desired: CONFIG_DOC,
  specified_sections: ["widgets"],
};
const APPLY_RECEIPT = (applied: boolean) => ({
  schema: "archway.reviews.config.v1",
  schema_version: "1",
  adapted_from: null,
  dry_run: !applied,
  applied,
  idempotent_replay: false,
  revision: "cfg_fedcba9876543210",
  before_revision: "cfg_0123456789abcdef",
  after_revision: "cfg_fedcba9876543210",
  content_sha256: SHA,
  plan: CONFIG_PLAN,
  config: CONFIG_DOC,
  rollback_snapshot: CONFIG_DOC,
});
const TRANSLATED: Out<"translateReview"> = {
  reviewId: "r/1",
  targetLang: "de",
  status: "translated",
  cached: false,
  translation: {
    revision: 1,
    isTranslated: true,
    translatedFrom: "en",
    translatedTo: "de",
    title: "Toll",
    body: "Sehr gut.",
    provider: "p",
    createdAt: DATE,
  },
};
const SUMMARY: Out<"generateAiSummary"> = {
  summaryText: "Buyers like it.",
  positiveThemes: ["warmth"],
  criticalThemes: [],
  modelId: "m",
  productId: "p1",
  sourceReviewCount: 3,
  minRatingSeen: 2,
  maxRatingSeen: 5,
  inputHash: "h",
  generatedAt: DATE,
};
const CHECKOUT: Out<"createBillingSubscription"> = {
  confirmationUrl: "https://c.test",
  subscription: {
    planTier: "growth",
    billingInterval: "monthly",
    status: "pending",
    externalSubscriptionId: null,
    monthlyOrderLimit: 1000,
    currentPeriodEnd: null,
    updatedAt: DATE,
  },
};
const ATTRIBUTION: Out<"getAttributionSummary"> = {
  days: 30,
  from: "2026-02-03",
  to: "2026-03-04",
  widgetViews: 4820,
  viewingSessions: 3110,
  interactingSessions: 742,
  interactions: { filterUses: 318, mediaOpens: 402, qaViews: 190, reviewClicks: 655 },
  interactionRate: 0.2386,
  influencedOrders: 64,
  viewOnlyOrders: 38,
  influencedRevenueCents: 523_400,
  currencyCode: "USD",
  influencedRevenueByCurrency: [{ currencyCode: "USD", cents: 523_400 }],
  influencedConversionRate: 0.0863,
  attributionWindowDays: 7,
  method: "interaction_within_7_days_engaged_line_items",
};
/** A brand-new store: no sessions, so every rate and the revenue are null. */
const ATTRIBUTION_EMPTY: Out<"getAttributionSummary"> = {
  ...ATTRIBUTION,
  widgetViews: 0,
  viewingSessions: 0,
  interactingSessions: 0,
  interactions: { filterUses: 0, mediaOpens: 0, qaViews: 0, reviewClicks: 0 },
  interactionRate: null,
  influencedOrders: 0,
  viewOnlyOrders: 0,
  influencedRevenueCents: null,
  currencyCode: null,
  influencedRevenueByCurrency: [],
  influencedConversionRate: null,
};

const QR_CODE = {
  targetUrl: "https://reviews.example.test/v1/pk_1/qr/store?utm_source=qr&utm_medium=packaging",
  svg: '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
  filename: "archway-reviews-qr-store.svg",
};

const SHOP_BATCH = {
  startedAt: DATE,
  finishedAt: new Date(DATE.getTime() + 1000),
  status: "completed",
  counts: {
    created: 8,
    queuedForModeration: 8,
    merged: 2,
    tombstoneSkipped: 1,
    unmapped: 0,
    conflicts: 0,
  },
} as const;

const rows: readonly Row[] = [
  {
    name: "getStoreQrCode",
    run: (c) => c.getStoreQrCode(),
    method: "GET",
    path: "/v1/admin/qr/store",
    respond: QR_CODE,
  },
  {
    name: "getProductQrCode (encodes the ID as one segment)",
    run: (c) => c.getProductQrCode(ID),
    method: "GET",
    path: `/v1/admin/qr/products/${ID_SEG}`,
    respond: QR_CODE,
  },
  {
    name: "setPendingEscalation",
    run: (c) => c.setPendingEscalation(ID, { revision: 2, version: 0, escalated: true }),
    method: "POST",
    path: `/v1/admin/moderation/items/${ID_SEG}/escalation`,
    body: { revision: 2, version: 0, escalated: true },
    respond: { version: 1, escalated: true },
  },
  {
    name: "getModerationItem",
    run: (c) => c.getModerationItem("r"),
    method: "GET",
    path: "/v1/admin/moderation/items/r",
    respond: moderationItem(ISO),
    result: moderationItem(DATE),
  },
  {
    name: "exportReviewRatings for the full filtered set",
    run: (c) =>
      c.exportReviewRatings({
        buyer: "verified",
        media: "video",
        source: "import_yotpo",
        state: "published",
      }),
    method: "GET",
    path: "/v1/admin/reviews?export=ratings&source=import_yotpo&media=video&buyer=verified&state=published",
    respond: [{ scope: "product", id: "42", stars: [1, 0, 0, 0, 1] }],
  },
  {
    name: "listDecidedReviews (no options)",
    run: (c) => c.listDecidedReviews(),
    method: "GET",
    path: "/v1/admin/reviews",
    respond: { items: [], total: 0, limit: 25, offset: 0 },
  },
  {
    name: "listDecidedReviews (all filters)",
    run: (c) =>
      c.listDecidedReviews({
        state: "rejected",
        productId: "p 1",
        rating: 2,
        subject: "store",
        replied: false,
        search: "a&b",
        limit: 10,
        offset: 20,
      }),
    method: "GET",
    path: "/v1/admin/reviews?state=rejected&productId=p+1&rating=2&subject=store&replied=false&search=a%26b&limit=10&offset=20",
    respond: { items: [], total: 0, limit: 10, offset: 20 },
  },
  {
    name: "listProducts (no options)",
    run: (c) => c.listProducts(),
    method: "GET",
    path: "/v1/admin/products",
    respond: { items: [] },
    result: [],
  },
  {
    name: "listProducts (search and limit)",
    run: (c) => c.listProducts({ search: "a&b", limit: 20 }),
    method: "GET",
    path: "/v1/admin/products?search=a%26b&limit=20",
    respond: { items: [{ productId: "849", name: null, reviewCount: 3 }] },
    result: [{ productId: "849", name: null, reviewCount: 3 }],
  },
  {
    name: "getDecidedReview",
    run: (c) => c.getDecidedReview("r1"),
    method: "GET",
    path: "/v1/admin/reviews/r1",
    respond: wire(DECIDED_DETAIL),
    result: DECIDED_DETAIL,
  },
  {
    name: "listReviewReplies (defaults)",
    run: (c) => c.listReviewReplies(ID),
    method: "GET",
    path: `/v1/admin/reviews/${ID_SEG}/replies`,
    respond: { items: [], total: 0, limit: 20, offset: 0 },
  },
  {
    name: "listReviewReplies (page)",
    run: (c) => c.listReviewReplies(ID, { limit: 10, offset: 20 }),
    method: "GET",
    path: `/v1/admin/reviews/${ID_SEG}/replies?limit=10&offset=20`,
    respond: { items: [], total: 25, limit: 10, offset: 20 },
  },
  {
    name: "getReviewTimeline",
    run: (c) => c.getReviewTimeline("r"),
    method: "GET",
    path: "/v1/admin/reviews/r/timeline",
    respond: { reviewId: "r", entries: [] },
  },
  {
    name: "setReviewAffiliation",
    run: (c) =>
      c.setReviewAffiliation(ID, { affiliation: "employee", reason: "staff", commandId: "cmd-1" }),
    method: "POST",
    path: `/v1/admin/reviews/${ID_SEG}/affiliation`,
    body: { affiliation: "employee", reason: "staff", commandId: "cmd-1" },
    respond: { reviewId: "r", affiliation: "employee" },
  },
  {
    name: "getIntegrityReport (window)",
    run: (c) => c.getIntegrityReport({ from: "2026-01-01T00:00:00.000Z", to: ISO }),
    method: "GET",
    path: `/v1/admin/integrity?from=2026-01-01T00%3A00%3A00.000Z&to=${encodeURIComponent(ISO)}`,
    respond: INTEGRITY,
  },
  {
    name: "getIntegrityReport (default)",
    run: (c) => c.getIntegrityReport(),
    method: "GET",
    path: "/v1/admin/integrity",
    respond: INTEGRITY,
  },
  {
    name: "getAttributionSummary (days)",
    run: (c) => c.getAttributionSummary({ days: 30 }),
    method: "GET",
    path: "/v1/admin/attribution/summary?days=30",
    respond: ATTRIBUTION,
  },
  {
    name: "getAttributionSummary (default)",
    run: (c) => c.getAttributionSummary(),
    method: "GET",
    path: "/v1/admin/attribution/summary",
    respond: ATTRIBUTION,
  },
  {
    name: "getAttributionSummary (null rates and revenue)",
    run: (c) => c.getAttributionSummary({ days: 30 }),
    method: "GET",
    path: "/v1/admin/attribution/summary?days=30",
    respond: ATTRIBUTION_EMPTY,
  },
  {
    name: "getAttributionSummary (several currencies)",
    run: (c) => c.getAttributionSummary(),
    method: "GET",
    path: "/v1/admin/attribution/summary",
    respond: {
      ...ATTRIBUTION,
      influencedRevenueCents: null,
      currencyCode: null,
      influencedRevenueByCurrency: [
        { currencyCode: "USD", cents: 1000 },
        { currencyCode: "EUR", cents: 500 },
      ],
    },
  },
  {
    name: "getSetupStatus",
    run: (c) => c.getSetupStatus(),
    method: "GET",
    path: "/v1/admin/setup",
    respond: JSON.parse(JSON.stringify(setupStatus())),
    result: setupStatus(),
  },
  {
    name: "getAnalytics",
    run: (c) => c.getAnalytics("12m"),
    method: "GET",
    path: "/v1/admin/analytics?range=12m",
    respond: JSON.parse(JSON.stringify(ANALYTICS)),
    result: ANALYTICS,
  },
  {
    name: "issueIncentive",
    run: (c) => c.issueIncentive(ID),
    method: "POST",
    path: `/v1/admin/incentives/issue/${ID_SEG}`,
    respond: { issued: false, reason: "program_disabled" },
  },
  {
    name: "listWebhookDeliveries",
    run: (c) => c.listWebhookDeliveries({ endpointId: "e 1", limit: 5 }),
    method: "GET",
    path: "/v1/admin/outbound-webhooks/deliveries?endpointId=e+1&limit=5",
    respond: wire({ deliveries: [WEBHOOK_DELIVERY] }),
    result: [WEBHOOK_DELIVERY],
  },
  {
    name: "listCustomQuestions",
    run: (c) => c.listCustomQuestions(),
    method: "GET",
    path: "/v1/admin/custom-questions",
    respond: wire({ questions: [QUESTION] }),
    result: [QUESTION],
  },
  {
    name: "createCustomQuestion",
    run: (c) =>
      c.createCustomQuestion({
        kind: "scale_1_5",
        attributeKey: "fit",
        label: "Fit",
        lowLabel: "Runs Small",
        midLabel: "True to Size",
        highLabel: "Runs Large",
      }),
    method: "POST",
    path: "/v1/admin/custom-questions",
    body: {
      kind: "scale_1_5",
      attributeKey: "fit",
      label: "Fit",
      lowLabel: "Runs Small",
      midLabel: "True to Size",
      highLabel: "Runs Large",
    },
    respond: wire(QUESTION),
    result: QUESTION,
  },
  {
    name: "updateCustomQuestion",
    run: (c) => c.updateCustomQuestion("q/1", { enabled: false, sortOrder: 3 }),
    method: "PATCH",
    path: "/v1/admin/custom-questions/q%2F1",
    body: { enabled: false, sortOrder: 3 },
    respond: wire({ ...QUESTION, enabled: false, sortOrder: 3 }),
    result: { ...QUESTION, enabled: false, sortOrder: 3 },
  },
  {
    name: "deleteCustomQuestion",
    run: (c) => c.deleteCustomQuestion("q/1"),
    method: "DELETE",
    path: "/v1/admin/custom-questions/q%2F1",
    respond: { deleted: true, id: "q/1" },
  },
  {
    name: "addProductGroupMember",
    run: (c) => c.addProductGroupMember(ID, { members: [{ productId: "p1", role: "variant" }] }),
    method: "POST",
    path: "/v1/admin/product-groups/members",
    body: { groupKey: ID, members: [{ productId: "p1", role: "variant" }] },
    respond: wire(GROUP),
    result: GROUP,
  },
  {
    name: "removeProductGroupMember",
    run: (c) => c.removeProductGroupMember(ID, "gid://shopify/Product/1"),
    method: "DELETE",
    path: `/v1/admin/product-groups/members?groupKey=${ID_QUERY}&productId=gid%3A%2F%2Fshopify%2FProduct%2F1`,
    respond: { removed: true },
  },
  {
    name: "deleteGroup",
    run: (c) => c.deleteGroup(ID),
    method: "DELETE",
    path: `/v1/admin/product-groups/${ID_SEG}`,
    respond: { deleted: true, productIds: ["p1"] },
  },
  {
    name: "createProductGroupShare",
    run: (c) => c.createProductGroupShare(ID, { targetTenantId: "tt", targetProductId: "tp" }),
    method: "POST",
    path: "/v1/admin/product-groups/shares",
    body: { groupKey: ID, targetTenantId: "tt", targetProductId: "tp" },
    respond: wire(SHARE),
    result: SHARE,
  },
  {
    name: "revokeProductGroupShare",
    run: (c) => c.revokeProductGroupShare(ID, "s/1"),
    method: "DELETE",
    path: `/v1/admin/product-groups/shares/s%2F1?groupKey=${ID_QUERY}`,
    respond: { revoked: true },
  },
  {
    name: "listIncomingShares",
    run: (c) => c.listIncomingShares(),
    method: "GET",
    path: "/v1/admin/product-groups/incoming-shares",
    respond: wire({ shares: [SHARE] }),
    result: [SHARE],
  },
  {
    name: "acceptIncomingShare",
    run: (c) => c.acceptIncomingShare("s/1"),
    method: "POST",
    path: "/v1/admin/product-groups/incoming-shares/s%2F1/accept",
    respond: wire(SHARE),
    result: SHARE,
  },
  {
    name: "revokeIncomingShare",
    run: (c) => c.revokeIncomingShare("s/1"),
    method: "DELETE",
    path: "/v1/admin/product-groups/incoming-shares/s%2F1",
    respond: { revoked: true },
  },
  {
    name: "listFeedStatus",
    run: (c) => c.listFeedStatus(),
    method: "GET",
    path: "/v1/admin/feeds",
    respond: wire({ channels: FEEDS }),
    result: FEEDS,
  },
  {
    name: "listSyndicationTargets",
    run: (c) => c.listSyndicationTargets(),
    method: "GET",
    path: "/v1/admin/syndication/targets",
    respond: wire({ targets: [TARGET] }),
    result: [TARGET],
  },
  {
    name: "upsertSyndicationTarget",
    run: (c) =>
      c.upsertSyndicationTarget({
        partner: "walmart",
        channel: "retail_syndication",
        transport: "https_push",
        endpointUrl: "https://partner.example/hook",
        credential: null,
        expectedUpdatedAt: ISO,
      }),
    method: "PUT",
    path: "/v1/admin/syndication/targets",
    body: {
      partner: "walmart",
      channel: "retail_syndication",
      transport: "https_push",
      endpointUrl: "https://partner.example/hook",
      credential: null,
      expectedUpdatedAt: ISO,
    },
    respond: wire({ target: TARGET }),
    result: TARGET,
  },
  {
    name: "disableSyndicationTarget",
    run: (c) => c.disableSyndicationTarget("t/1", ISO),
    method: "POST",
    path: "/v1/admin/syndication/targets/t%2F1/disable",
    body: { expectedUpdatedAt: ISO },
    respond: wire({ target: TARGET }),
    result: TARGET,
  },
  {
    name: "listSyndicationDeliveries",
    run: (c) => c.listSyndicationDeliveries({ targetId: "t1", status: "dead_letter", limit: 7 }),
    method: "GET",
    path: "/v1/admin/syndication/deliveries?targetId=t1&status=dead_letter&limit=7",
    respond: wire({ deliveries: [SYNDICATION_DELIVERY] }),
    result: [SYNDICATION_DELIVERY],
  },
  {
    name: "enqueueSyndicationDelivery",
    run: (c) => c.enqueueSyndicationDelivery({ targetId: "t1", batchKey: "b1" }),
    method: "POST",
    path: "/v1/admin/syndication/deliveries",
    body: { targetId: "t1", batchKey: "b1" },
    respond: { deliveryId: "d1", duplicate: false, reviewCount: 2, payloadSha256: "ab" },
  },
  {
    name: "dispatchSyndicationDeliveries (no limit)",
    run: (c) => c.dispatchSyndicationDeliveries(),
    method: "POST",
    path: "/v1/admin/syndication/deliveries/dispatch",
    respond: { claimed: 1, delivered: 1, retried: 0, deadLettered: 0 },
  },
  {
    name: "dispatchSyndicationDeliveries (limit)",
    run: (c) => c.dispatchSyndicationDeliveries({ limit: 3 }),
    method: "POST",
    path: "/v1/admin/syndication/deliveries/dispatch",
    body: { limit: 3 },
    respond: { claimed: 0, delivered: 0, retried: 0, deadLettered: 0 },
  },
  {
    name: "getGsrEligibility",
    run: (c) => c.getGsrEligibility(),
    method: "GET",
    path: "/v1/admin/syndication/gsr-eligibility",
    respond: { eligible: false, reviewCount12m: 0, averageRating: null, issues: ["x"] },
  },
  {
    name: "getSyndicationAnalytics",
    run: (c) => c.getSyndicationAnalytics(7),
    method: "GET",
    path: "/v1/admin/syndication/analytics?days=7",
    respond: {
      windowDays: 7,
      generatedAt: ISO,
      partners: [
        {
          targetId: "t1",
          partner: "walmart",
          channel: "retail_syndication",
          transport: "sftp_direct",
          enabled: true,
          deliveries: { delivered: 2, failed: 1, deadLetter: 0, pending: 0 },
          successRate: 2 / 3,
          reviewsSyndicated: 12,
          removalBatchesDelivered: 0,
          lastSuccessfulSyncAt: ISO,
        },
      ],
      feeds: [{ channel: "google_v2_4", pullCount: 0, reviewsLastPull: null, lastPulledAt: null }],
    },
    result: {
      windowDays: 7,
      generatedAt: DATE,
      partners: [
        {
          targetId: "t1",
          partner: "walmart",
          channel: "retail_syndication",
          transport: "sftp_direct",
          enabled: true,
          deliveries: { delivered: 2, failed: 1, deadLetter: 0, pending: 0 },
          successRate: 2 / 3,
          reviewsSyndicated: 12,
          removalBatchesDelivered: 0,
          lastSuccessfulSyncAt: DATE,
        },
      ],
      feeds: [{ channel: "google_v2_4", pullCount: 0, reviewsLastPull: null, lastPulledAt: null }],
    },
  },
  {
    name: "getShopIntake",
    run: (c) => c.getShopIntake(),
    method: "GET",
    path: "/v1/admin/shop-app/intake",
    respond: wire({ batches: [SHOP_BATCH] }),
    result: { batches: [SHOP_BATCH] },
  },
  {
    name: "syncShopApp",
    run: (c) => c.syncShopApp({ productId: "p1" }),
    method: "POST",
    path: "/v1/admin/shop-app/sync",
    body: { productId: "p1" },
    respond: { productId: "p1", reviewCount: 4 },
  },
  {
    name: "ingestShopApp",
    run: (c) => c.ingestShopApp({ reviews: [{ id: "x" }] }),
    method: "POST",
    path: "/v1/admin/shop-app/ingest",
    body: { reviews: [{ id: "x" }] },
    respond: { imported: 1, skippedTombstoned: 0, skippedDuplicate: 0, invalid: 0 },
  },
  {
    name: "getConfigSchema",
    run: (c) => c.getConfigSchema(),
    method: "GET",
    path: "/v1/config/schema.json",
    respond: { $id: "x", title: "t", type: "object", properties: {} },
  },
  {
    name: "getMcpManifest",
    run: (c) => c.getMcpManifest(),
    method: "GET",
    path: "/mcp/manifest",
    respond: {
      schema: "archway.mcp.v1",
      server: { name: "archway-reviews", version: "0.1.0" },
      endpoints: { mcp: "/v1/mcp" },
      resources: [],
      tools: [
        {
          name: "list_queue",
          description: "d",
          readOnly: true,
          approvalRequired: false,
          personOnly: false,
          inputSchema: { type: "object" },
        },
      ],
    },
  },
  {
    name: "exportConfigV1",
    run: (c) => c.exportConfigV1(),
    method: "GET",
    path: "/v1/config/export",
    respond: { revision: "cfg_0123456789abcdef", content_sha256: SHA, config: CONFIG_DOC },
  },
  {
    name: "validateConfigV1 (doc only)",
    run: (c) => c.validateConfigV1({ schema: "d" }),
    method: "POST",
    path: "/v1/config/validate",
    body: { config: { schema: "d" } },
    respond: CONFIG_VALIDATION,
  },
  {
    name: "validateConfigV1 (overlay)",
    run: (c) => c.validateConfigV1({ schema: "d" }, { overlay: { a: 1 } }),
    method: "POST",
    path: "/v1/config/validate",
    body: { config: { schema: "d" }, overlay: { a: 1 } },
    respond: CONFIG_VALIDATION,
  },
  {
    name: "diffConfigV1",
    run: (c) => c.diffConfigV1({ schema: "d" }, { prune: true }),
    method: "POST",
    path: "/v1/config/diff",
    body: { config: { schema: "d" }, prune: true },
    respond: CONFIG_PLAN,
  },
  {
    name: "applyConfigV1",
    run: (c) =>
      c.applyConfigV1({
        config: { schema: "d" },
        dryRun: false,
        prune: false,
        expectedRevision: "cfg_0123456789abcdef",
        planHash: "sha256:x",
        idempotencyKey: "idem-1",
      }),
    method: "POST",
    path: "/v1/config/apply",
    body: {
      config: { schema: "d" },
      dry_run: false,
      prune: false,
      expected_revision: "cfg_0123456789abcdef",
      plan_hash: "sha256:x",
      idempotency_key: "idem-1",
    },
    respond: APPLY_RECEIPT(true),
  },
  {
    name: "applyConfigV1 (confirmed removals)",
    run: (c) =>
      c.applyConfigV1({
        config: { schema: "d" },
        dryRun: false,
        prune: true,
        authorizeDestructive: true,
      }),
    method: "POST",
    path: "/v1/config/apply",
    body: { config: { schema: "d" }, dry_run: false, prune: true, authorize_destructive: true },
    respond: APPLY_RECEIPT(true),
  },
  {
    name: "sendManualReviewRequest",
    run: (c) =>
      c.sendManualReviewRequest({ to: "buyer@example.com", productId: "p-1", orderId: "1001" }),
    method: "POST",
    path: "/v1/admin/requests/manual",
    body: { to: "buyer@example.com", productId: "p-1", orderId: "1001" },
    respond: { requestId: "req-1", status: "queued", queued: true },
  },
  {
    name: "applyConfigV1 (config only)",
    run: (c) => c.applyConfigV1({ config: {} }),
    method: "POST",
    path: "/v1/config/apply",
    body: { config: {} },
    respond: APPLY_RECEIPT(false),
  },
  {
    name: "generateAiSummary (force)",
    run: (c) => c.generateAiSummary("p1", { force: true }),
    method: "POST",
    path: "/v1/admin/ai/summary",
    body: { productId: "p1", force: true },
    respond: wire(SUMMARY),
    result: SUMMARY,
  },
  {
    name: "generateAiSummary (unchanged request)",
    run: (c) => c.generateAiSummary("p1"),
    method: "POST",
    path: "/v1/admin/ai/summary",
    body: { productId: "p1" },
    respond: wire(SUMMARY),
    result: SUMMARY,
  },
  {
    name: "translateReview (translated)",
    run: (c) => c.translateReview("r/1", "de"),
    method: "POST",
    path: "/v1/admin/ai/reviews/r%2F1/translate",
    body: { targetLang: "de" },
    respond: wire(TRANSLATED),
    result: TRANSLATED,
  },
  {
    name: "translateReview (same language)",
    run: (c) => c.translateReview("r1", "en"),
    method: "POST",
    path: "/v1/admin/ai/reviews/r1/translate",
    body: { targetLang: "en" },
    respond: { reviewId: "r1", targetLang: "en", status: "same_language", sourceLang: "en" },
  },
  {
    name: "createBillingSubscription (trialDays)",
    run: (c) =>
      c.createBillingSubscription({
        planTier: "growth",
        billingInterval: "monthly",
        returnUrl: "https://x.test/r",
        trialDays: 14,
      }),
    method: "POST",
    path: "/v1/admin/billing/subscribe",
    body: {
      planTier: "growth",
      billingInterval: "monthly",
      returnUrl: "https://x.test/r",
      trialDays: 14,
    },
    respond: wire(CHECKOUT),
    result: CHECKOUT,
  },
];

describe("admin client route table", () => {
  it("pins the same review on AI draft and send while preserving legacy requests", async () => {
    const expectedSource = { revision: 3, decisionId: "83aae550-1574-4ca5-90c5-2e4cd822de30" };
    const draft = harness(200, {
      draftBody: "Thanks.",
      lint: { clean: true, hits: [] },
      requiresHumanApproval: true,
    });
    await draft.client.draftAiReply(ID, expectedSource);
    await draft.client.draftAiReply(ID);
    const draftUrl = `${BASE}/v1/admin/ai/reviews/${ID_SEG}/draft-reply`;
    expect(draft.calls).toEqual([
      { method: "POST", url: draftUrl, body: { expectedSource } },
      { method: "POST", url: draftUrl, body: undefined },
    ]);
    const reply = harness(200, { id: "reply-1", reviewId: ID, shownOnSite: true, emailed: false });
    const manual = { body: "Thanks.", shownOnSite: true, emailed: false };
    const generated = { ...manual, commandId: crypto.randomUUID(), expectedSource };
    await reply.client.postReply(ID, generated);
    await reply.client.postReply(ID, manual);
    const replyUrl = `${BASE}/v1/admin/reviews/${ID_SEG}/replies`;
    expect(reply.calls).toEqual([
      { method: "POST", url: replyUrl, body: generated },
      { method: "POST", url: replyUrl, body: manual },
    ]);
  });

  it.each(rows)("$name", async (row) => {
    const { calls, client } = harness(200, row.respond);
    const result = await row.run(client);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({
      method: row.method,
      url: `${BASE}${row.path}`,
      body: row.body,
    });
    expect(result).toEqual(row.result ?? row.respond);
  });
});

const fetchUntilAborted: typeof fetch = (_input, init) =>
  new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
  });

describe("admin client media preview", () => {
  it("forwards the abort signal so an obsolete download can be cancelled", async () => {
    const controller = new AbortController();
    const fetchImpl = fetchUntilAborted;
    const client = createReviewsAdminClient({ baseUrl: BASE, fetchImpl });
    const pending = client.fetchModerationMediaPreview("rev/1", "med/1", {
      signal: controller.signal,
    });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });
});

const MALFORMED = [
  ["getModerationItem {}", (c: ReviewsAdminClient) => c.getModerationItem(ID), {}],
  ["getModerationQueue [null]", (c: ReviewsAdminClient) => c.getModerationQueue(), [null]],
  [
    "getModerationQueue {items:[{}]}",
    (c: ReviewsAdminClient) => c.getModerationQueue(),
    { items: [{}] },
  ],
  [
    "listDecidedReviews items [null]",
    (c: ReviewsAdminClient) => c.listDecidedReviews(),
    { items: [null], total: 1, limit: 25, offset: 0 },
  ],
  [
    "listDecidedReviews negative total",
    (c: ReviewsAdminClient) => c.listDecidedReviews(),
    { items: [], total: -1, limit: 25, offset: 0 },
  ],
  [
    "listDecidedReviews missing pagination",
    (c: ReviewsAdminClient) => c.listDecidedReviews(),
    { items: [] },
  ],
  ["getDecidedReview {}", (c: ReviewsAdminClient) => c.getDecidedReview(ID), { id: "r" }],
  [
    "listProducts item without a count",
    (c: ReviewsAdminClient) => c.listProducts(),
    { items: [{ productId: "849", name: null }] },
  ],
  [
    "listReviewReplies items [{}]",
    (c: ReviewsAdminClient) => c.listReviewReplies(ID),
    { items: [{}], total: 1, limit: 20, offset: 0 },
  ],
  [
    "listReviewReplies missing pagination",
    (c: ReviewsAdminClient) => c.listReviewReplies(ID),
    { items: [] },
  ],
  [
    "getReviewTimeline [null]",
    (c: ReviewsAdminClient) => c.getReviewTimeline(ID),
    { entries: [null] },
  ],
  [
    "getModerationAlerts [null]",
    (c: ReviewsAdminClient) => c.getModerationAlerts(),
    { alerts: [null] },
  ],
  ["listQaQueue [null]", (c: ReviewsAdminClient) => c.listQaQueue({}), [null]],
  ["listProductGroups [{}]", (c: ReviewsAdminClient) => c.listProductGroups(), { groups: [{}] }],
  [
    "listSyndicationTargets [null]",
    (c: ReviewsAdminClient) => c.listSyndicationTargets(),
    { targets: [null] },
  ],
  [
    "listWebhookDeliveries [null]",
    (c: ReviewsAdminClient) => c.listWebhookDeliveries(),
    { deliveries: [null] },
  ],
  [
    "listSyndicationDeliveries [{}]",
    (c: ReviewsAdminClient) => c.listSyndicationDeliveries(),
    { deliveries: [{}] },
  ],
  [
    "listExperiments [null]",
    (c: ReviewsAdminClient) => c.listExperiments(),
    { experiments: [null] },
  ],
  [
    "getStoreQrCode with HTML instead of SVG",
    (c: ReviewsAdminClient) => c.getStoreQrCode(),
    { ...QR_CODE, svg: "<img src=x onerror=alert(1)>" },
  ],
  [
    "getProductQrCode with a path in the filename",
    (c: ReviewsAdminClient) => c.getProductQrCode(ID),
    { ...QR_CODE, filename: "../evil.svg" },
  ],
] as const;

describe("admin client malformed 200 bodies", () => {
  it.each(MALFORMED)("%s throws invalid_response", async (_name, run, body) => {
    const error = await failure(run, 200, body);
    expect(error).toBeInstanceOf(ReviewsAdminApiError);
    expect(error).toMatchObject({ status: 200, code: "invalid_response" });
  });
});

const invalid = { status: 200, code: "invalid_response" };

it("accepts only complete variant targets from the question API", async () => {
  const question = {
    ...QUESTION,
    scope: "variants",
    variantProductId: "boots",
    variantIds: ["small", "large"],
  };
  const { client } = harness(200, wire({ questions: [question] }));
  await expect(client.listCustomQuestions()).resolves.toEqual([question]);
  for (const changes of [
    { variantProductId: undefined },
    { variantIds: [] },
    { variantIds: ["a", "a"] },
    { productIds: ["boots"] },
    { scope: "store" },
  ]) {
    const response = wire({ questions: [{ ...question, ...changes }] });
    expect(await failure((c) => c.listCustomQuestions(), 200, response)).toMatchObject(invalid);
  }
});
const queueItem = moderationItem(ISO);

describe("Shop intake", () => {
  it("keeps an empty history distinct from a completed batch without usable counts", async () => {
    for (const batches of [[], [{ ...SHOP_BATCH, counts: null }]]) {
      const { client } = harness(200, { batches });
      await expect(client.getShopIntake()).resolves.toEqual({ batches });
    }
  });

  const { counts } = SHOP_BATCH;
  const fullHistory = Array.from({ length: 10 }, () => ({
    ...SHOP_BATCH,
    counts: { ...counts, created: 1000, queuedForModeration: 1000, merged: 0, tombstoneSkipped: 0 },
  }));
  it("accepts ten batches with tied start times and counters at the limit", async () => {
    const history = { batches: fullHistory };
    await expect(harness(200, history).client.getShopIntake()).resolves.toEqual(history);
  });

  const badResponses: [string, unknown][] = [
    ["a bare list", [SHOP_BATCH]],
    ["a non-list history", { batches: SHOP_BATCH }],
    ["extra response fields", { batches: [], tenantId: "other" }],
    ["more than ten batches", { batches: [...fullHistory, SHOP_BATCH] }],
    ["oldest first", { batches: [{ ...SHOP_BATCH, startedAt: new Date(0) }, SHOP_BATCH] }],
  ];
  it.each(badResponses)("rejects %s", async (_why, body) => {
    await expect(harness(200, body).client.getShopIntake()).rejects.toMatchObject(invalid);
  });

  const badBatches: [string, Record<string, unknown>][] = [
    ["an identifier", { id: "batch-1" }],
    ["a rating", { rating: 5 }],
    ["an unknown status", { status: "published" }],
    ["an impossible date", { startedAt: "2026-02-30T00:00:00.000Z" }],
    ["a numeric end time", { finishedAt: DATE.getTime() }],
    ["an end before the start", { finishedAt: new Date(0) }],
    ["a finished running batch", { status: "running", counts: null }],
    ["unfinished totals", { finishedAt: null }],
    ["failed totals", { status: "failed" }],
    ["running totals", { status: "running", finishedAt: null }],
    ["missing counts", { counts: undefined }],
    ["a missing counter", { counts: { ...counts, conflicts: undefined } }],
    ["an extra counter", { counts: { ...counts, publishedOnImport: 1 } }],
    ["a negative counter", { counts: { ...counts, merged: -1 } }],
    ["a fractional counter", { counts: { ...counts, unmapped: 0.5 } }],
    ["a string counter", { counts: { ...counts, created: "8" } }],
    ["an oversized counter", { counts: { ...counts, tombstoneSkipped: 1001 } }],
    ["more queued than created", { counts: { ...counts, queuedForModeration: 9 } }],
  ];
  it.each(badBatches)("rejects a batch with %s", async (_why, patch) => {
    const body = { batches: [{ ...SHOP_BATCH, ...patch }] };
    await expect(harness(200, body).client.getShopIntake()).rejects.toMatchObject(invalid);
  });

  it.each([
    [401, "unauthorized"],
    [403, "actor_not_allowed"],
    [404, "not_found"],
  ] as const)("preserves %i without a fallback request", async (status, code) => {
    const { client, calls } = harness(status, { error: code });
    await expect(client.getShopIntake()).rejects.toMatchObject({ status, code });
    expect(calls).toHaveLength(1);
  });
});

describe("W2B attribution summary validation", () => {
  const bad: readonly (readonly [string, object])[] = [
    ["a negative order count", { influencedOrders: -1 }],
    ["a fractional view count", { widgetViews: 1.5 }],
    ["a rate that is a string", { interactionRate: "0.2" }],
    ["a rate that is undefined", { influencedConversionRate: undefined }],
    ["revenue as a string", { influencedRevenueCents: "100" }],
    ["fractional revenue", { influencedRevenueCents: 10.5 }],
    ["an empty currency code", { currencyCode: "" }],
    ["a malformed day", { from: "03/04/2026" }],
    ["zero days", { days: 0 }],
    ["a missing interactions block", { interactions: undefined }],
    ["a bad interaction count", { interactions: { ...ATTRIBUTION.interactions, qaViews: -2 } }],
    ["a bad currency row", { influencedRevenueByCurrency: [{ currencyCode: "USD" }] }],
    ["another window", { attributionWindowDays: 14 }],
    ["another method", { method: "last_click" }],
  ];

  it.each(bad)("rejects %s", async (_name, patch) => {
    const error = await failure((c) => c.getAttributionSummary(), 200, {
      ...ATTRIBUTION,
      ...patch,
    });
    expect(error).toMatchObject(invalid);
  });

  it("rejects an empty object and a list", async () => {
    expect(await failure((c) => c.getAttributionSummary(), 200, {})).toMatchObject(invalid);
    expect(await failure((c) => c.getAttributionSummary(), 200, [])).toMatchObject(invalid);
  });

  it("surfaces a plan error with its code", async () => {
    const error = await failure((c) => c.getAttributionSummary(), 402, { error: "plan_required" });
    expect(error).toMatchObject({ status: 402, code: "plan_required" });
  });
});

describe("R7 P2-04 decided review list and detail decisions", () => {
  it("accepts a detail decision as a DecisionRecord with action", async () => {
    const review = await harness(200, wire(DECIDED_DETAIL)).client.getDecidedReview("r1");
    expect(review.decision).toEqual(DECISION);
  });

  it("accepts a list decision as a summary with kind", async () => {
    const page = await harness(
      200,
      wire({ items: [DECIDED_ITEM], total: 1, limit: 25, offset: 0 }),
    ).client.listDecidedReviews();
    expect(page.items[0]?.decision).toEqual(DECISION_SUMMARY);
  });

  it("rejects a detail whose decision is the list summary shape", async () => {
    const body = wire({ ...DECIDED_DETAIL, decision: DECISION_SUMMARY });
    expect(await failure((c) => c.getDecidedReview("r1"), 200, body)).toMatchObject(invalid);
  });

  it("rejects a list item whose decision is a full DecisionRecord", async () => {
    const body = wire({
      items: [{ ...DECIDED_ITEM, decision: DECISION }],
      total: 1,
      limit: 25,
      offset: 0,
    });
    expect(await failure((c) => c.listDecidedReviews(), 200, body)).toMatchObject(invalid);
  });
});

describe("R7 P2-05 nested elements Studio reads", () => {
  it.each([
    [
      "a queue item with media [null]",
      (c: ReviewsAdminClient) => c.getModerationQueue(),
      [{ ...queueItem, review: { ...queueItem.review, media: [null] } }],
    ],
    [
      "a moderation item whose media lacks kind",
      (c: ReviewsAdminClient) => c.getModerationItem("r"),
      { ...queueItem, review: { ...queueItem.review, media: [{ id: "m1", status: "pending" }] } },
    ],
    [
      "a moderation item with flags [null]",
      (c: ReviewsAdminClient) => c.getModerationItem("r"),
      {
        ...queueItem,
        review: { ...queueItem.review, pending: { ...queueItem.review.pending, flags: [null] } },
      },
    ],
    [
      "a timeline decision entry without its decision",
      (c: ReviewsAdminClient) => c.getReviewTimeline("r1"),
      { reviewId: "r1", entries: [{ kind: "decision", at: ISO }] },
    ],
    [
      "a timeline decision entry with a list-shaped decision",
      (c: ReviewsAdminClient) => c.getReviewTimeline("r1"),
      {
        reviewId: "r1",
        entries: [{ kind: "decision", at: ISO, decision: wire(DECISION_SUMMARY) }],
      },
    ],
    [
      "a timeline entry of an unknown kind",
      (c: ReviewsAdminClient) => c.getReviewTimeline("r1"),
      { reviewId: "r1", entries: [{ kind: "reply", at: ISO }] },
    ],
    [
      "a syndication target without updatedAt",
      (c: ReviewsAdminClient) => c.listSyndicationTargets(),
      { targets: [{ ...(wire(TARGET) as object), updatedAt: undefined }] },
    ],
    [
      "a webhook endpoint without topics",
      (c: ReviewsAdminClient) => c.listOutboundWebhooks(),
      { endpoints: [{ ...(wire(WEBHOOK_ENDPOINT) as object), topics: undefined }] },
    ],
    [
      "a webhook endpoint with an empty topic",
      (c: ReviewsAdminClient) => c.listOutboundWebhooks(),
      { endpoints: [{ ...(wire(WEBHOOK_ENDPOINT) as object), topics: [""] }] },
    ],
    [
      "an incoming share without status",
      (c: ReviewsAdminClient) => c.listIncomingShares(),
      { shares: [{ ...(wire(SHARE) as object), status: undefined }] },
    ],
    [
      "a webhook delivery without nextAttemptAt",
      (c: ReviewsAdminClient) => c.listWebhookDeliveries(),
      { deliveries: [{ ...(wire(WEBHOOK_DELIVERY) as object), nextAttemptAt: undefined }] },
    ],
    [
      "a syndication delivery with a string attempts count",
      (c: ReviewsAdminClient) => c.listSyndicationDeliveries(),
      { deliveries: [{ ...(wire(SYNDICATION_DELIVERY) as object), attempts: "0" }] },
    ],
    [
      "an experiment variant without blocks",
      (c: ReviewsAdminClient) => c.listExperiments(),
      {
        experiments: [
          {
            experimentId: "e1",
            name: "E",
            slot: "before_pay_button",
            status: "running",
            winnerVariantKey: null,
            variants: [{ variantKey: "a", weight: 50 }],
          },
        ],
      },
    ],
  ])("rejects %s", async (_name, run, body) => {
    expect(await failure(run, 200, body)).toMatchObject(invalid);
  });

  it("accepts a timeline with every entry kind auditTimeline emits", async () => {
    const entries = [
      { kind: "revision", at: DATE, n: 1, screening: "clean" },
      { kind: "decision", at: DATE, decision: DECISION },
      { kind: "erased", at: DATE },
    ];
    const timeline = await harness(200, wire({ reviewId: "r1", entries })).client.getReviewTimeline(
      "r1",
    );
    expect(timeline.entries).toEqual(entries);
  });
});

const EVERY_JSON_CALL = {
  getModerationQueue: (c) => c.getModerationQueue(),
  getModerationItem: (c) => c.getModerationItem("r"),
  setPendingEscalation: (c) =>
    c.setPendingEscalation("r", { revision: 2, version: 0, escalated: true }),
  bulkReviewFollowUp: (c) => c.bulkReviewFollowUp({}, { action: "escalate", exclude: [] }),
  getReviewFollowUp: (c) => c.getReviewFollowUp("rev-d-201"),
  saveReviewFollowUp: (c) =>
    c.saveReviewFollowUp("rev-d-201", {
      version: 0,
      tags: ["fit"],
      note: "Review with team",
      escalated: false,
      assignment: "claim",
    }),
  exportReviewRows: (c) => c.exportReviewRows(),
  exportReviewRatings: (c) => c.exportReviewRatings(),
  listDecidedReviews: (c) => c.listDecidedReviews(),
  getDecidedReview: (c) => c.getDecidedReview("r"),
  listProducts: (c) => c.listProducts(),
  listReviewReplies: (c) => c.listReviewReplies("r"),
  getReviewTimeline: (c) => c.getReviewTimeline("r"),
  setReviewAffiliation: (c) =>
    c.setReviewAffiliation("r", { affiliation: "employee", reason: "x", commandId: "c" }),
  getIntegrityReport: (c) => c.getIntegrityReport(),
  getSetupStatus: (c) => c.getSetupStatus(),
  issueIncentive: (c) => c.issueIncentive("r"),
  listWebhookDeliveries: (c) => c.listWebhookDeliveries(),
  addProductGroupMember: (c) => c.addProductGroupMember("g", { members: [] }),
  removeProductGroupMember: (c) => c.removeProductGroupMember("g", "p"),
  deleteGroup: (c) => c.deleteGroup("g"),
  createProductGroupShare: (c) =>
    c.createProductGroupShare("g", { targetTenantId: "t", targetProductId: "p" }),
  revokeProductGroupShare: (c) => c.revokeProductGroupShare("g", "s"),
  listIncomingShares: (c) => c.listIncomingShares(),
  acceptIncomingShare: (c) => c.acceptIncomingShare("s"),
  revokeIncomingShare: (c) => c.revokeIncomingShare("s"),
  listFeedStatus: (c) => c.listFeedStatus(),
  listSyndicationTargets: (c) => c.listSyndicationTargets(),
  upsertSyndicationTarget: (c) =>
    c.upsertSyndicationTarget({
      partner: "walmart",
      channel: "google_v2_4",
      transport: "https_push",
    }),
  disableSyndicationTarget: (c) => c.disableSyndicationTarget("t", ISO),
  listSyndicationDeliveries: (c) => c.listSyndicationDeliveries(),
  enqueueSyndicationDelivery: (c) => c.enqueueSyndicationDelivery({ targetId: "t", batchKey: "b" }),
  dispatchSyndicationDeliveries: (c) => c.dispatchSyndicationDeliveries(),
  getGsrEligibility: (c) => c.getGsrEligibility(),
  getSyndicationAnalytics: (c) => c.getSyndicationAnalytics(),
  getShopIntake: (c) => c.getShopIntake(),
  syncShopApp: (c) => c.syncShopApp({ productId: "p" }),
  ingestShopApp: (c) => c.ingestShopApp({ reviews: [] }),
  getConfigSchema: (c) => c.getConfigSchema(),
  getMcpManifest: (c) => c.getMcpManifest(),
  exportConfigV1: (c) => c.exportConfigV1(),
  validateConfigV1: (c) => c.validateConfigV1({}),
  diffConfigV1: (c) => c.diffConfigV1({}),
  applyConfigV1: (c) => c.applyConfigV1({ config: {} }),
  getModerationAlerts: (c) => c.getModerationAlerts(),
  decideReview: (c) => c.decideReview("r", { decision: {}, commandId: "c" }),
  bulkDecide: (c) =>
    c.bulkDecide({
      action: "publish",
      commandId: "c",
      items: [{ reviewId: "r", expectedRevision: 1 }],
    }),
  moderateReviewMedia: (c) => c.moderateReviewMedia("r", "m", "reject"),
  postReply: (c) => c.postReply("r", { body: "b", shownOnSite: true, emailed: false }),
  editReply: (c) => c.editReply("r", "p", { body: "b" }),
  showReply: (c) => c.showReply("r", "p"),
  getFitEvidence: (c) => c.getFitEvidence("boots"),
  listQaQueue: (c) => c.listQaQueue(),
  moderateQuestion: (c) => c.moderateQuestion("q", "published"),
  answerQuestion: (c) => c.answerQuestion("q", { body: "b" }),
  updateQaAnswer: (c) => c.updateQaAnswer("a", { state: "hidden" }),
  setReviewAttributes: (c) => c.setReviewAttributes("r", []),
  generateAiSummary: (c) => c.generateAiSummary("p"),
  draftAiReply: (c) => c.draftAiReply("r"),
  translateReview: (c) => c.translateReview("r", "de"),
  getIncentiveProgram: (c) => c.getIncentiveProgram(),
  updateIncentiveProgram: (c) =>
    c.updateIncentiveProgram({
      enabled: false,
      rewardType: "free_shipping",
      rewardValue: 0,
      currencyCode: null,
      minOrderCents: null,
      codePrefix: "T",
      expiresInDays: 30,
      requireMedia: false,
      disclosureText: "d",
    }),
  listIncentiveIssuances: (c) => c.listIncentiveIssuances(),
  listSamplingCampaigns: (c) => c.listSamplingCampaigns(),
  getSamplingCampaign: (c) => c.getSamplingCampaign("c"),
  createSamplingCampaign: (c) => c.createSamplingCampaign({ name: "n", productIds: ["p"] }),
  transitionSamplingCampaign: (c) => c.transitionSamplingCampaign("c", "activate"),
  listSamplingRecipients: (c) => c.listSamplingRecipients("c"),
  enrollSamplingRecipients: (c) =>
    c.enrollSamplingRecipients("c", [{ email: "a@example.com", productId: "p" }]),
  markSamplingShipped: (c) => c.markSamplingShipped("c", { recipientIds: ["r"] }),
  optOutSamplingRecipient: (c) => c.optOutSamplingRecipient("c", "r"),
  listOutboundWebhooks: (c) => c.listOutboundWebhooks(),
  createOutboundWebhook: (c) => c.createOutboundWebhook({ url: "https://h.test", topics: [] }),
  deleteOutboundWebhook: (c) => c.deleteOutboundWebhook("e"),
  listCustomQuestions: (c) => c.listCustomQuestions(),
  createCustomQuestion: (c) =>
    c.createCustomQuestion({ kind: "single_choice", attributeKey: "k", label: "K", options: [] }),
  updateCustomQuestion: (c) => c.updateCustomQuestion("q", { enabled: true }),
  deleteCustomQuestion: (c) => c.deleteCustomQuestion("q"),
  listIntegrations: (c) => c.listIntegrations(),
  saveIntegration: (c) =>
    c.saveIntegration("klaviyo", { enabled: true, settings: { syncProfileAttributes: true } }),
  deleteIntegration: (c) => c.deleteIntegration("klaviyo"),
  testIntegration: (c) => c.testIntegration("klaviyo"),
  listIntegrationDeliveries: (c) => c.listIntegrationDeliveries(),
  listFlowActionRuns: (c) => c.listFlowActionRuns(),
  listFlowDeliveries: (c) => c.listFlowDeliveries(),
  replayFlowDelivery: (c) => c.replayFlowDelivery("fd-1"),
  getBillingSubscription: (c) => c.getBillingSubscription(),
  createBillingSubscription: (c) =>
    c.createBillingSubscription({
      planTier: "growth",
      billingInterval: "monthly",
      returnUrl: "https://r.test",
    }),
  getAnalytics: (c) => c.getAnalytics("30d"),
  getRequestHealth: (c) => c.getRequestHealth(),
  previewRequestEmail: (c) => c.previewRequestEmail({}),
  sendTestRequestEmail: (c) => c.sendTestRequestEmail({ to: "a@b.test" }),
  sendManualReviewRequest: (c) => c.sendManualReviewRequest({ to: "a@b.test", productId: "p-1" }),
  getStoreQrCode: (c) => c.getStoreQrCode(),
  getProductQrCode: (c) => c.getProductQrCode("p"),
  listExperiments: (c) => c.listExperiments(),
  getExperimentLift: (c) => c.getExperimentLift("e"),
  refreshExperimentRollups: (c) => c.refreshExperimentRollups(),
  getAttributionSummary: (c) => c.getAttributionSummary(),
  getReplyTemplates: (c) => c.getReplyTemplates(),
  setReplyTemplates: (c) => c.setReplyTemplates({ version: 0, templates: [] }),
  getReviewViews: (c) => c.getReviewViews(),
  setReviewViews: (c) => c.setReviewViews({ version: 0, views: [] }),
  previewImport: (c) => c.previewImport({ format: "judgeme", payload: "body,rating\nGreat,5" }),
  runImport: (c) => c.runImport({ format: "judgeme", payload: "" }),
  copyImportPictures: (c) => c.copyImportPictures({ format: "judgeme", payload: "", from: 0 }),
  listImports: (c) => c.listImports(),
  listProductGroups: (c) => c.listProductGroups(),
  upsertProductGroup: (c) =>
    c.upsertProductGroup({ groupKey: "g", title: "G", scope: "sku_family" }),
  rotateFeedToken: (c) => c.rotateFeedToken("google_v2_4"),
  exportProfile: (c) => c.exportProfile(),
  planProfile: (c) => c.planProfile({}),
  applyProfile: (c) => c.applyProfile({ profile: {}, expectedVersion: 1, planHash: "h" }),
  listDataRequestExports: (c) => c.listDataRequestExports(),
  runOrderBackfill: (c) => c.runOrderBackfill({ mode: "evidence_only" }),
  reconnectHost: (c) => c.reconnectHost(),
  activateCutover: (c) => c.activateCutover({ confirmIncumbentDisabled: true }),
  listRemoderation: (c) => c.listRemoderation(),
  resolveRemoderation: (c) => c.resolveRemoderation("rm-1", "keep_existing"),
  bulkResolveRemoderation: (c) => c.bulkResolveRemoderation(["rm-1"], "hold_offline"),
} satisfies Record<
  Exclude<
    keyof ReviewsAdminClient,
    | "getModerationMediaPreviewUrl"
    | "fetchModerationMediaPreview"
    | "exportReviewsCsv"
    // A data request export is any JSON object, `{}` included, saved as the API sent it.
    | "getDataRequestExport"
    // The SMS credentials route answers with the stored settings or an empty 204.
    | "saveSmsCredentials"
  >,
  (c: ReviewsAdminClient) => Promise<unknown>
>;
const JSON_CALLS = Object.entries(EVERY_JSON_CALL);

describe("R7 P2-06 empty successes never bypass validation", () => {
  it.each(JSON_CALLS)("%s rejects HTTP 200 {}", async (_name, run) => {
    expect(await failure(run, 200, {})).toMatchObject(invalid);
  });

  it.each(
    JSON_CALLS.filter(([name]) => name !== "deleteOutboundWebhook" && name !== "deleteIntegration"),
  )("%s rejects HTTP 204", async (_name, run) => {
    const error = await failure(run, 204, null);
    expect(error).toBeInstanceOf(ReviewsAdminApiError);
    expect(error).toMatchObject({ status: 204, code: "invalid_response" });
  });

  it("lets only the void deleteOutboundWebhook resolve null for HTTP 204", async () => {
    expect(await harness(204, null).client.deleteOutboundWebhook("e1")).toBeNull();
    expect(
      await harness(200, { deleted: true, id: "e1" }).client.deleteOutboundWebhook("e1"),
    ).toEqual({ deleted: true, id: "e1" });
  });
});

const pageWith = (overrides: object) => ({
  items: [],
  total: 0,
  limit: 25,
  offset: 0,
  ...overrides,
});

describe("R7 P2-07 pagination is whole, in range and within the backend cap", () => {
  const pages = [
    ["limit 0", { limit: 0 }],
    ["limit 1.5", { limit: 1.5 }],
    ["offset 0.5", { offset: 0.5 }],
    ["offset -1", { offset: -1 }],
    ["total -1", { total: -1 }],
    ["total 2.5", { total: 2.5 }],
    ["limit 99999", { limit: 99999 }],
    ["offset 10001", { offset: 10_001 }],
    ["limit as a string", { limit: "25" }],
  ] as const;

  it.each(pages)("listDecidedReviews rejects %s", async (_name, overrides) => {
    expect(await failure((c) => c.listDecidedReviews(), 200, pageWith(overrides))).toMatchObject(
      invalid,
    );
  });

  it.each(pages)("listReviewReplies rejects %s", async (_name, overrides) => {
    expect(await failure((c) => c.listReviewReplies("r1"), 200, pageWith(overrides))).toMatchObject(
      invalid,
    );
  });

  it("holds each endpoint to its own cap: 100 decided reviews, 50 replies", async () => {
    const decided = pageWith({ limit: 100, offset: 10_000, total: 10_001 });
    await expect(harness(200, decided).client.listDecidedReviews()).resolves.toEqual(decided);
    expect(
      await failure((c) => c.listDecidedReviews(), 200, pageWith({ limit: 101 })),
    ).toMatchObject(invalid);
    const replies = pageWith({ limit: 50, offset: 10_000 });
    await expect(harness(200, replies).client.listReviewReplies("r1")).resolves.toEqual(replies);
    expect(
      await failure((c) => c.listReviewReplies("r1"), 200, pageWith({ limit: 51 })),
    ).toMatchObject(invalid);
  });
});

describe("R7 P2-02 moderation alerts carry a boolean active flag", () => {
  it("returns active exactly as the backend sends it", async () => {
    const alerts = [ALERT, { ...ALERT, id: "a2", active: false }];
    const { client } = harness(200, wire({ alerts }));
    expect(await client.getModerationAlerts({ activeOnly: false })).toEqual(alerts);
  });

  it.each([
    ["missing", undefined],
    ["a string", "true"],
    ["null", null],
  ])("rejects an alert whose active is %s", async (_name, active) => {
    const body = { alerts: [{ ...(wire(ALERT) as object), active }] };
    expect(await failure((c) => c.getModerationAlerts(), 200, body)).toMatchObject(invalid);
  });
});

describe("admin client date revival", () => {
  it("revives decided review decision.at and list timestamps", async () => {
    const { client } = harness(
      200,
      wire({ items: [DECIDED_ITEM], total: 1, limit: 25, offset: 0 }),
    );
    const page = await client.listDecidedReviews();
    expect(page.items[0]?.submittedAt).toEqual(DATE);
    expect(page.items[0]?.decision.at).toEqual(DATE);
    const { client: single } = harness(200, wire(DECIDED_DETAIL));
    expect((await single.getDecidedReview("r1")).decision.at).toBeInstanceOf(Date);
  });

  it("revives timeline entry at, including nested decision records", async () => {
    const { client } = harness(200, {
      reviewId: "r1",
      entries: [
        { kind: "revision", at: ISO, n: 1, screening: "clean" },
        { kind: "decision", at: ISO, decision: wire(DECISION) },
        { kind: "erased", at: ISO },
      ],
    });
    const timeline = await client.getReviewTimeline("r1");
    expect(timeline.entries.map((e) => e.at)).toEqual([DATE, DATE, DATE]);
    const decision = timeline.entries[1];
    expect(decision?.kind === "decision" && decision.decision.at).toEqual(DATE);
  });
});

describe("admin client errors", () => {
  it("throws ReviewsAdminApiError with the 403 actor_not_allowed code", async () => {
    const { client } = harness(403, { error: "actor_not_allowed" });
    const error = await client.getIntegrityReport().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ReviewsAdminApiError);
    expect(error).toMatchObject({ status: 403, code: "actor_not_allowed" });
  });

  it("throws ReviewsAdminApiError with the 402 plan code and detail", async () => {
    const { client } = harness(402, { error: "plan_upgrade_required", detail: { need: "scale" } });
    const error = await client
      .createProductGroupShare("g", { targetTenantId: "t", targetProductId: "p" })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ReviewsAdminApiError);
    expect(error).toMatchObject({
      status: 402,
      code: "plan_upgrade_required",
      detail: { need: "scale" },
    });
  });

  it("reads a destructive apply the API refuses as code DESTRUCTIVE_NOT_AUTHORIZED", async () => {
    const { calls, client } = harness(403, {
      error: { code: "DESTRUCTIVE_NOT_AUTHORIZED", message: "confirm removals" },
    });
    const error = await client
      .applyConfigV1({ config: {}, dryRun: false, prune: true })
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 403, code: "DESTRUCTIVE_NOT_AUTHORIZED" });
    expect(calls[0]!.body).not.toHaveProperty("authorize_destructive");
  });

  it("reads the nested config v1 error shape", async () => {
    const { client } = harness(409, {
      error: { code: "REVISION_CONFLICT", message: "stale", details: { current: "cfg_1" } },
    });
    const error = await client.applyConfigV1({ config: {} }).catch((e: unknown) => e);
    expect(error).toMatchObject({
      status: 409,
      code: "REVISION_CONFLICT",
      detail: { current: "cfg_1" },
    });
  });
});

const decisionWith = (patch: object) => ({ ...(wire(DECISION) as object), ...patch });
const timeline = (decision: unknown) => ({
  reviewId: "r1",
  entries: [{ kind: "decision", at: ISO, decision }],
});
const getTimeline = (c: ReviewsAdminClient) => c.getReviewTimeline("r1");
const noEvidence = { ...(wire(DECISION) as Record<string, unknown>) };
delete noEvidence.evidence;
const block = { type: "callout_banner", tone: "info", title: "T", body: "B" };
const profileWith = (blocks: unknown[]) => ({
  tenantId: "t1",
  version: 1,
  profile: {
    ...DEFAULT_REVIEWS_PROFILE,
    checkoutCro: {
      blocks: blocks.map((b, i) => ({
        id: `b${i}`,
        slot: "after_order_summary",
        order: i + 1,
        enabled: true,
        block: b,
      })),
      experiments: [],
    },
  },
});
const experimentWith = (b: unknown) => ({
  experiments: [
    {
      experimentId: "e1",
      name: "E",
      slot: "before_pay_button",
      status: "running",
      winnerVariantKey: null,
      variants: [{ variantKey: "a", weight: 100, blocks: [{ id: "x", order: 1, block: b }] }],
    },
  ],
});
const badBlocks = [
  { type: "trust_grid", columns: 2, items: [null] },
  { type: "trust_grid", columns: 2, items: [{ icon: "star", title: "T" }] },
  { type: "marquee" },
  { type: "callout_banner", tone: "loud", title: "T", body: "B" },
];

describe("R8 response validation gaps", () => {
  it.each([
    ["a decision without evidence", getTimeline, timeline(noEvidence)],
    [
      "a decision actor kind of external",
      getTimeline,
      timeline(
        decisionWith({
          actor: { kind: "external", id: null, role: null, rule: null, policyVersion: null },
        }),
      ),
    ],
    [
      "a decision with an invalid evidence kind",
      getTimeline,
      timeline(decisionWith({ evidence: { kind: "hunch" } })),
    ],
    [
      "a decision reason outside the closed set",
      getTimeline,
      timeline(decisionWith({ reason: "dislike" })),
    ],
    [
      "a list decision kind outside the closed set",
      (c: ReviewsAdminClient) => c.listDecidedReviews(),
      {
        items: [
          { ...(wire(DECIDED_ITEM) as object), decision: { ...DECISION_SUMMARY, kind: "archive" } },
        ],
        total: 1,
        limit: 25,
        offset: 0,
      },
    ],
    [
      "a media status of archived",
      (c: ReviewsAdminClient) => c.getModerationItem("r"),
      {
        ...queueItem,
        review: {
          ...queueItem.review,
          media: [{ id: "m1", kind: "image", status: "archived", width: 1, height: 1 }],
        },
      },
    ],
    [
      "a media kind of audio",
      (c: ReviewsAdminClient) => c.getModerationItem("r"),
      {
        ...queueItem,
        review: {
          ...queueItem.review,
          media: [{ id: "m1", kind: "audio", status: "pending", width: 1, height: 1 }],
        },
      },
    ],
    [
      "a subscription status of expired",
      (c: ReviewsAdminClient) =>
        c.createBillingSubscription({
          planTier: "growth",
          billingInterval: "monthly",
          returnUrl: "https://r.test",
        }),
      { ...CHECKOUT, subscription: { ...CHECKOUT.subscription, status: "expired" } },
    ],
    [
      "a subscription plan tier of platinum",
      (c: ReviewsAdminClient) =>
        c.createBillingSubscription({
          planTier: "growth",
          billingInterval: "monthly",
          returnUrl: "https://r.test",
        }),
      { ...CHECKOUT, subscription: { ...CHECKOUT.subscription, planTier: "platinum" } },
    ],
    [
      "a syndication target updatedAt of 2026-02-30",
      (c: ReviewsAdminClient) => c.listSyndicationTargets(),
      { targets: [{ ...(wire(TARGET) as object), updatedAt: "2026-02-30T13:15:17.123Z" }] },
    ],
    [
      "a decision at of 2026-04-31",
      getTimeline,
      timeline(decisionWith({ at: "2026-04-31T00:00:00.000Z" })),
    ],
    [
      "a media-adjacent submittedAt of hour 24",
      (c: ReviewsAdminClient) => c.getModerationItem("r"),
      { ...queueItem, review: { ...queueItem.review, submittedAt: "2026-03-04T24:00:00.000Z" } },
    ],
    ...badBlocks.flatMap(
      (b) =>
        [
          [
            `an exported profile block ${JSON.stringify(b)}`,
            (c: ReviewsAdminClient) => c.exportProfile(),
            profileWith([block, b]),
          ],
          [
            `an experiment block ${JSON.stringify(b)}`,
            (c: ReviewsAdminClient) => c.listExperiments(),
            experimentWith(b),
          ],
        ] as const,
    ),
  ] as const)("rejects %s", async (_name, run, body) => {
    const error = await failure(run, 200, body);
    expect(error).toBeInstanceOf(ReviewsAdminApiError);
    expect(error).toMatchObject(invalid);
  });

  it("accepts null evidence and every valid actor kind", async () => {
    for (const kind of ["person", "rule", "import"] as const) {
      const decision = { ...DECISION, actor: { ...DECISION.actor, kind } };
      const result = await harness(200, wire(timeline(decision))).client.getReviewTimeline("r1");
      expect(result.entries[0]).toMatchObject({ decision: { actor: { kind }, evidence: null } });
    }
  });

  it("accepts every evidence shape the backend stores", async () => {
    for (const evidence of [
      { kind: "flag", flagId: "f1" },
      { kind: "span", quote: "q" },
      { kind: "note", text: "n" },
      { kind: "erased" },
    ]) {
      const decision = { ...DECISION, action: "reject", reason: "fake", evidence };
      const result = await harness(200, wire(timeline(decision))).client.getReviewTimeline("r1");
      expect(result.entries[0]).toMatchObject({ decision: { evidence } });
    }
  });

  it("accepts every checkout block variant on profile and experiment endpoints", async () => {
    const blocks = [
      {
        type: "rating_banner",
        scoreMode: "live",
        minReviewsToShow: 1,
        countFormat: "exact",
        maxStars: 5,
        starStyle: "stars",
        starColor: "#FFFFFF",
        labelTemplate: "{count} reviews",
        backgroundColor: "#000000",
      },
      {
        type: "trust_grid",
        columns: 2,
        items: [
          { icon: "star", title: "A", subtitle: "B" },
          { icon: { url: "https://a.test/i.png", alt: "i" }, title: "C", subtitle: "D" },
        ],
      },
      {
        type: "quote_card",
        matchMode: "store_top",
        verifiedOnly: true,
        minRating: 5,
        maxBodyChars: 180,
      },
      block,
      { type: "control_holdout" },
    ];
    await expect(harness(200, profileWith(blocks)).client.exportProfile()).resolves.toBeDefined();
    for (const b of blocks) {
      await expect(harness(200, experimentWith(b)).client.listExperiments()).resolves.toHaveLength(
        1,
      );
    }
  });

  it.each(["pending", "published", "rejected"])("accepts media status %s", async (status) => {
    const item = {
      ...queueItem,
      review: {
        ...queueItem.review,
        media: [{ id: "m1", kind: "video", status, width: null, height: null }],
      },
    };
    await expect(harness(200, wire(item)).client.getModerationItem("r")).resolves.toBeDefined();
  });
});

describe("R9 P2-02 per-review reads reject a response for another review", () => {
  const otherDecision = { ...DECISION, reviewId: "r2" };
  it.each([
    [
      "detail id",
      (c: ReviewsAdminClient) => c.getDecidedReview("r1"),
      { ...DECIDED_DETAIL, id: "r2", decision: otherDecision },
    ],
    [
      "detail decision reviewId",
      (c: ReviewsAdminClient) => c.getDecidedReview("r1"),
      { ...DECIDED_DETAIL, decision: otherDecision },
    ],
    ["moderation item id", (c: ReviewsAdminClient) => c.getModerationItem("r2"), queueItem],
    ["timeline reviewId", (c: ReviewsAdminClient) => c.getReviewTimeline("r2"), timeline(DECISION)],
    ["timeline decision reviewId", getTimeline, timeline(otherDecision)],
  ] as const)("rejects a mismatched %s", async (_name, run, body) => {
    const error = await failure(run, 200, wire(body));
    expect(error).toBeInstanceOf(ReviewsAdminApiError);
    expect(error).toMatchObject(invalid);
  });
});

describe("R9 P2-03 decision evidence accepts every displayEvidence output", () => {
  const long = "x".repeat(MAX_EVIDENCE_DISPLAY_CHARS + 1);
  const shown = [
    null,
    "short legacy evidence",
    long,
    { kind: "flag", flagId: "f1" },
    { kind: "span", quote: long },
    { kind: "note", text: long },
    { kind: "flag", flagId: "f".repeat(40_000) },
    { kind: "legacy", blob: "x".repeat(40_000) },
    { blob: "x".repeat(40_000) },
    ["x".repeat(40_000)],
    { kind: "erased" },
  ].map(displayEvidence);

  it.each(shown.map((evidence) => [JSON.stringify(evidence).slice(0, 60), evidence]))(
    "accepts %s on detail and timeline",
    async (_name, evidence) => {
      const decision = { ...DECISION, action: "reject", reason: "fake", evidence };
      const detail = await harness(
        200,
        wire({ ...DECIDED_DETAIL, decision }),
      ).client.getDecidedReview("r1");
      expect(detail.decision.evidence).toEqual(evidence);
      const audit = await harness(200, wire(timeline(decision))).client.getReviewTimeline("r1");
      expect(audit.entries[0]).toMatchObject({ decision: { evidence } });
    },
  );

  it("still rejects a decision without an evidence key", async () => {
    expect(await failure(getTimeline, 200, timeline(noEvidence))).toMatchObject(invalid);
    expect(
      await failure((c) => c.getDecidedReview("r1"), 200, {
        ...(wire(DECIDED_DETAIL) as object),
        decision: noEvidence,
      }),
    ).toMatchObject(invalid);
  });
});

describe("R9 P2-04 checkout blocks follow the domain bounds", () => {
  const items = [
    { icon: "star", title: "A", subtitle: "B" },
    { icon: "lock", title: "C", subtitle: "D" },
  ];
  const quote = {
    type: "quote_card",
    matchMode: "store_top",
    verifiedOnly: true,
    minRating: 5,
    maxBodyChars: 180,
  };
  const cases = [
    [
      "icon spaceship",
      { type: "trust_grid", columns: 2, items: [{ ...items[0], icon: "spaceship" }, items[1]] },
    ],
    ["empty items", { type: "trust_grid", columns: 2, items: [] }],
    ["color green", { ...quote, backgroundColor: "green" }],
    ["maxBodyChars 0", { ...quote, maxBodyChars: 0 }],
  ] as const;

  it.each(cases)("rejects %s on exportProfile and listExperiments", async (_name, b) => {
    expect(await failure((c) => c.exportProfile(), 200, profileWith([b]))).toMatchObject(invalid);
    expect(await failure((c) => c.listExperiments(), 200, experimentWith(b))).toMatchObject(
      invalid,
    );
  });

  it("rejects an unknown slot on exportProfile and listExperiments", async () => {
    const profile = profileWith([block]) as { profile: { checkoutCro: { blocks: object[] } } };
    profile.profile.checkoutCro.blocks = [
      { ...profile.profile.checkoutCro.blocks[0], slot: "header" },
    ];
    expect(await failure((c) => c.exportProfile(), 200, profile)).toMatchObject(invalid);
    const experiments = experimentWith(block);
    const bad = { experiments: [{ ...experiments.experiments[0], slot: "header" }] };
    expect(await failure((c) => c.listExperiments(), 200, bad)).toMatchObject(invalid);
  });
});

describe("R9 P2-05 screening flags use the domain checks and statuses", () => {
  it.each([
    ["status archived", { ...FLAG, status: "archived" }],
    ["unknown check", { ...FLAG, check: "sentiment" }],
  ])("rejects a flag with %s", async (_name, flag) => {
    const item = {
      ...queueItem,
      review: { ...queueItem.review, pending: { ...queueItem.review.pending, flags: [flag] } },
    };
    expect(await failure((c) => c.getModerationItem("r"), 200, item)).toMatchObject(invalid);
    expect(
      await failure(
        (c) => c.getDecidedReview("r1"),
        200,
        wire({ ...DECIDED_DETAIL, flags: [flag] }),
      ),
    ).toMatchObject(invalid);
    const page = { items: [{ ...DECIDED_ITEM, flags: [flag] }], total: 1, limit: 25, offset: 0 };
    expect(await failure((c) => c.listDecidedReviews(), 200, wire(page))).toMatchObject(invalid);
  });
});

describe("R9 P2-06 decided reads accept only decided states", () => {
  it.each(["pending", "erased", "unknown"])(
    "rejects state %s on list and detail",
    async (state) => {
      const page = { items: [{ ...DECIDED_ITEM, state }], total: 1, limit: 25, offset: 0 };
      expect(await failure((c) => c.listDecidedReviews(), 200, wire(page))).toMatchObject(invalid);
      expect(
        await failure((c) => c.getDecidedReview("r1"), 200, wire({ ...DECIDED_DETAIL, state })),
      ).toMatchObject(invalid);
    },
  );
});

describe("R10 P2-01 a decision with a long span quote parses", () => {
  it("accepts the displayEvidence of a 4,001-char quote from decideReview", async () => {
    const quote = "q".repeat(MAX_EVIDENCE_DISPLAY_CHARS + 1);
    const evidence = displayEvidence({ kind: "span", quote });
    const decision = { ...DECISION, action: "reject", reason: "fake", evidence };
    const { client } = harness(200, wire(decision));
    const record = await client.decideReview("r1", {
      decision: {
        action: "reject",
        revision: 1,
        reason: "fake",
        evidence: { kind: "span", quote },
      },
      commandId: "cmd-long",
    });
    expect(record.evidence).toEqual({
      kind: "span",
      quote: "q".repeat(MAX_EVIDENCE_DISPLAY_CHARS),
      truncated: true,
    });
  });
});

const decided = (id: string) => ({
  ...DECIDED_DETAIL,
  id,
  decision: { ...DECISION, reviewId: id },
});
const item = (id: string) => ({ ...queueItem, review: { ...queueItem.review, id } });
const audit = (id: string) => ({
  reviewId: id,
  entries: [{ kind: "decision", at: ISO, decision: { ...DECISION, reviewId: id } }],
});

describe("R10 P2-02 review identity ignores UUID case", () => {
  const lower = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const upper = lower.toUpperCase();
  const other = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
  const reads = [
    ["detail", (c: ReviewsAdminClient, id: string) => c.getDecidedReview(id), decided],
    ["moderation item", (c: ReviewsAdminClient, id: string) => c.getModerationItem(id), item],
    ["timeline", (c: ReviewsAdminClient, id: string) => c.getReviewTimeline(id), audit],
  ] as const;

  it.each(reads)("accepts an uppercase request for a lowercase %s", async (_n, run, body) => {
    await expect(run(harness(200, wire(body(lower))).client, upper)).resolves.toBeDefined();
  });

  it.each(reads)("rejects a different UUID on %s", async (_n, run, body) => {
    expect(await failure((c) => run(c, upper), 200, wire(body(other)))).toMatchObject(invalid);
  });

  it.each(reads)("compares opaque ids exactly on %s", async (_n, run, body) => {
    expect(await failure((c) => run(c, "Rev-1"), 200, wire(body("rev-1")))).toMatchObject(invalid);
    expect(await failure((c) => run(c, "rev-1"), 200, wire(body("rev-2")))).toMatchObject(invalid);
  });
});

describe("R10 P2-03 small legacy evidence parses after displayEvidence", () => {
  it.each([[{ kind: "legacy", blob: "old" }], [[1, 2]]])(
    "accepts the display form of %j on detail and timeline",
    async (stored) => {
      const evidence = displayEvidence(stored);
      const decision = { ...DECISION, action: "reject", reason: "fake", evidence };
      const detail = await harness(
        200,
        wire({ ...DECIDED_DETAIL, decision }),
      ).client.getDecidedReview("r1");
      expect(detail.decision.evidence).toEqual(evidence);
      const read = await harness(200, wire(timeline(decision))).client.getReviewTimeline("r1");
      expect(read.entries[0]).toMatchObject({ decision: { evidence } });
    },
  );

  it("still rejects raw malformed evidence that bypassed the server", async () => {
    const decision = decisionWith({ evidence: { kind: "hunch" } });
    expect(await failure(getTimeline, 200, timeline(decision))).toMatchObject(invalid);
  });
});

const variant = (weight: number, blocks: unknown[] = [{ id: "x", order: 1, block }]) => ({
  variantKey: `v${weight}`,
  weight,
  blocks,
});
const experiment = (patch: object) => ({
  experiments: [{ ...experimentWith(block).experiments[0], ...patch }],
});
const profileBlock = (patch: object) => {
  const body = profileWith([block]);
  const blocks = body.profile.checkoutCro.blocks;
  return {
    ...body,
    profile: {
      ...body.profile,
      checkoutCro: { ...body.profile.checkoutCro, blocks: [{ ...blocks[0], ...patch }] },
    },
  };
};

describe("R10 P2-04 checkout profiles and experiments follow the enclosing bounds", () => {
  it("accepts valid bounds", async () => {
    await expect(
      harness(200, profileBlock({ order: 100 })).client.exportProfile(),
    ).resolves.toBeDefined();
    await expect(
      harness(
        200,
        experiment({ name: "n".repeat(120), variants: [variant(60), variant(40)] }),
      ).client.listExperiments(),
    ).resolves.toHaveLength(1);
  });

  it("rejects a static block with order 0", async () => {
    expect(await failure((c) => c.exportProfile(), 200, profileBlock({ order: 0 }))).toMatchObject(
      invalid,
    );
  });

  it.each([
    ["a 121-char name", { name: "n".repeat(121) }],
    ["weight 0", { variants: [variant(0), variant(100)] }],
    ["weights totaling 50", { variants: [variant(50)] }],
    ["empty variants", { variants: [] }],
    ["empty variant blocks", { variants: [variant(100, [])] }],
  ])("rejects an experiment with %s on listExperiments and exportProfile", async (_n, patch) => {
    const body = experiment(patch);
    expect(await failure((c) => c.listExperiments(), 200, body)).toMatchObject(invalid);
    const profile = profileWith([block]);
    const withExperiment = {
      ...profile,
      profile: {
        ...profile.profile,
        checkoutCro: { ...profile.profile.checkoutCro, experiments: body.experiments },
      },
    };
    expect(await failure((c) => c.exportProfile(), 200, withExperiment)).toMatchObject(invalid);
  });
});

describe("R10 P2-05 moderation alerts use the canonical kinds, states and checks", () => {
  it.each([
    ["flagChecks sentiment", { flagChecks: ["sentiment"] }],
    ["unknown screening", { screening: "maybe" }],
    ["kind flagged_day_5", { kind: "flagged_day_5" }],
  ])("rejects an alert with %s", async (_n, patch) => {
    const body = { alerts: [{ ...(wire(ALERT) as object), ...patch }] };
    expect(await failure((c) => c.getModerationAlerts(), 200, body)).toMatchObject(invalid);
  });

  it("accepts a flagged alert with canonical checks", async () => {
    const alert = {
      ...ALERT,
      kind: "flagged_day_10",
      screening: "flagged",
      flagChecks: ["spam_links"],
    };
    const { client } = harness(200, wire({ alerts: [alert] }));
    expect(await client.getModerationAlerts()).toEqual([alert]);
  });
});

describe("R11 P2-01 decision evidence must have exactly its kind's fields", () => {
  let deep: unknown = [];
  for (let i = 0; i < 3_000; i++) deep = [deep];
  it.each([
    ["a flag with truncated invalid", { kind: "flag", flagId: "f1", truncated: "invalid" }],
    ["a flag with an extra key", { kind: "flag", flagId: "f1", extra: 1 }],
    ["a span with an extra key", { kind: "span", quote: "q", extra: 1 }],
    ["a note with an extra key", { kind: "note", text: "n", extra: 1 }],
    ["erased with an extra key", { kind: "erased", extra: 1 }],
    ["a marker with an extra key", { truncated: true, extra: 1 }],
    ["a marker with an unknown kind", { kind: "hunch", truncated: true }],
  ])("rejects %s", async (_name, evidence) => {
    expect(await failure(getTimeline, 200, timeline(decisionWith({ evidence })))).toMatchObject(
      invalid,
    );
  });

  it.each([
    [{ kind: "flag", flagId: "f1", truncated: "invalid" }],
    [{ kind: "note", text: "ok", extra: deep }],
  ])("accepts the clean marker displayEvidence returns for %#", async (stored) => {
    const evidence = displayEvidence(stored);
    expect(evidence).toMatchObject({ truncated: true });
    const read = await harness(200, timeline(decisionWith({ evidence }))).client.getReviewTimeline(
      "r1",
    );
    expect(read.entries[0]).toMatchObject({ decision: { evidence } });
  });
});

const decidedPage = (row: object) => wire({ items: [row], total: 1, limit: 25, offset: 0 });
const pendingWith = (patch: object) => ({
  ...queueItem,
  review: { ...queueItem.review, pending: { ...queueItem.review.pending, ...patch } },
});
const reviewWith = (patch: object) => ({ ...queueItem, review: { ...queueItem.review, ...patch } });
const question = (state: string) => ({
  id: "q1",
  productId: "p1",
  authorDisplayName: null,
  body: "b",
  state,
  submittedAt: ISO,
  publishedAt: null,
});

describe("R11 P2-06 Studio reads reject values outside closed domain enums", () => {
  it.each([
    [
      "queue screening maybe",
      (c: ReviewsAdminClient) => c.getModerationQueue(),
      { items: [pendingWith({ screening: "maybe" })] },
    ],
    [
      "item screening maybe",
      (c: ReviewsAdminClient) => c.getModerationItem("r"),
      pendingWith({ screening: "maybe" }),
    ],
    [
      "item subjectKind collection",
      (c: ReviewsAdminClient) => c.getModerationItem("r"),
      reviewWith({ subjectKind: "collection" }),
    ],
    [
      "item state archived",
      (c: ReviewsAdminClient) => c.getModerationItem("r"),
      reviewWith({ state: "archived" }),
    ],
    [
      "decided list affiliation partner",
      (c: ReviewsAdminClient) => c.listDecidedReviews(),
      decidedPage({ ...DECIDED_ITEM, affiliation: "partner" }),
    ],
    [
      "decided list subjectKind collection",
      (c: ReviewsAdminClient) => c.listDecidedReviews(),
      decidedPage({ ...DECIDED_ITEM, subjectKind: "collection" }),
    ],
    [
      "decided detail action archive",
      (c: ReviewsAdminClient) => c.getDecidedReview("r1"),
      wire({ ...DECIDED_DETAIL, decision: { ...DECIDED_DETAIL.decision, action: "archive" } }),
    ],
    [
      "decided detail stateAfter archived",
      (c: ReviewsAdminClient) => c.getDecidedReview("r1"),
      wire({ ...DECIDED_DETAIL, decision: { ...DECIDED_DETAIL.decision, stateAfter: "archived" } }),
    ],
    [
      "timeline screening maybe",
      getTimeline,
      { reviewId: "r1", entries: [{ kind: "revision", at: ISO, n: 1, screening: "maybe" }] },
    ],
    [
      "affiliation result partner",
      (c: ReviewsAdminClient) =>
        c.setReviewAffiliation("r", { affiliation: "employee", reason: "x", commandId: "c" }),
      { reviewId: "r", affiliation: "partner" },
    ],
    [
      "webhook delivery status failed",
      (c: ReviewsAdminClient) => c.listWebhookDeliveries(),
      wire({ deliveries: [{ ...WEBHOOK_DELIVERY, status: "failed" }] }),
    ],
    [
      "webhook delivery topic unknown",
      (c: ReviewsAdminClient) => c.listWebhookDeliveries(),
      wire({ deliveries: [{ ...WEBHOOK_DELIVERY, topic: "review.liked" }] }),
    ],
    [
      "syndication delivery status sent",
      (c: ReviewsAdminClient) => c.listSyndicationDeliveries(),
      wire({ deliveries: [{ ...SYNDICATION_DELIVERY, status: "sent" }] }),
    ],
    [
      "syndication target partner amazon",
      (c: ReviewsAdminClient) => c.listSyndicationTargets(),
      wire({ targets: [{ ...TARGET, partner: "amazon" }] }),
    ],
    [
      "syndication target channel unknown",
      (c: ReviewsAdminClient) => c.listSyndicationTargets(),
      wire({ targets: [{ ...TARGET, channel: "pinterest" }] }),
    ],
    [
      "syndication target transport ftp",
      (c: ReviewsAdminClient) => c.listSyndicationTargets(),
      wire({ targets: [{ ...TARGET, transport: "ftp" }] }),
    ],
    [
      "share status declined",
      (c: ReviewsAdminClient) => c.listIncomingShares(),
      wire({ shares: [{ ...SHARE, status: "declined" }] }),
    ],
    [
      "question state archived",
      (c: ReviewsAdminClient) => c.moderateQuestion("q1", "published"),
      question("archived"),
    ],
    [
      "answer authorKind bot",
      (c: ReviewsAdminClient) => c.answerQuestion("q1", { body: "b" }),
      { id: "a1", authorKind: "bot", authorDisplayName: null, body: "b", createdAt: ISO },
    ],
    [
      "issue result reason unknown",
      (c: ReviewsAdminClient) => c.issueIncentive("r"),
      { issued: false, reason: "nope" },
    ],
  ])("rejects %s", async (_name, run, body) => {
    expect(await failure(run, 200, body)).toMatchObject(invalid);
  });

  it("accepts the canonical values", async () => {
    const page = await harness(
      200,
      decidedPage({ ...DECIDED_ITEM, affiliation: "affiliated" }),
    ).client.listDecidedReviews();
    expect(page.items[0]?.affiliation).toBe("affiliated");
    const read = await harness(200, question("hidden")).client.moderateQuestion("q1", "hidden");
    expect(read.state).toBe("hidden");
  });
});

const ISSUANCE = {
  id: "iss-1",
  tenantId: "t1",
  reviewId: "r1",
  rewardType: "percentage_off",
  rewardValue: 10,
  currencyCode: null,
  couponCode: "SAVE10",
  externalDiscountId: null,
  provider: "capture",
  state: "issued",
  issuedAt: ISO,
  expiresAt: ISO,
  revokedAt: null,
  erasedAt: null,
};

describe("R12 P2-05/06/07 strict list issuance, config/profile, and domain enum validation", () => {
  it.each([
    [
      "incentive issuance list state pending",
      (c: ReviewsAdminClient) => c.listIncentiveIssuances(),
      { issuances: [{ ...ISSUANCE, state: "pending" }] },
    ],
    [
      "config export unknown redacted_sections",
      (c: ReviewsAdminClient) => c.exportConfigV1(),
      {
        revision: "cfg_0123456789abcdef",
        content_sha256: SHA,
        config: CONFIG_DOC,
        redacted_sections: ["widgets"],
      },
    ],
    [
      "config validation unknown specified_sections",
      (c: ReviewsAdminClient) => c.validateConfigV1(CONFIG_DOC),
      { ...CONFIG_VALIDATION, specified_sections: ["unknown_section"] },
    ],
    [
      "config diff unknown schema",
      (c: ReviewsAdminClient) => c.diffConfigV1(CONFIG_DOC),
      { ...CONFIG_PLAN, schema: "archway.reviews.config.v2" },
    ],
    [
      "config diff unknown schema_version",
      (c: ReviewsAdminClient) => c.diffConfigV1(CONFIG_DOC),
      { ...CONFIG_PLAN, schema_version: "2" },
    ],
    [
      "config diff unknown specified_sections",
      (c: ReviewsAdminClient) => c.diffConfigV1(CONFIG_DOC),
      { ...CONFIG_PLAN, specified_sections: ["billing"] },
    ],
    [
      "config apply unknown schema",
      (c: ReviewsAdminClient) => c.applyConfigV1({ config: CONFIG_DOC }),
      { ...APPLY_RECEIPT(true), schema: "archway.reviews.config.v2" },
    ],
    [
      "config apply unknown schema_version",
      (c: ReviewsAdminClient) => c.applyConfigV1({ config: CONFIG_DOC }),
      { ...APPLY_RECEIPT(true), schema_version: "2" },
    ],
    [
      "profile export unsupported schemaVersion",
      (c: ReviewsAdminClient) => c.exportProfile(),
      {
        tenantId: "t1",
        version: 1,
        profile: { ...DEFAULT_REVIEWS_PROFILE, schemaVersion: "archway.reviews.profile.v2" },
      },
    ],
    [
      "profile export missing screening check",
      (c: ReviewsAdminClient) => c.exportProfile(),
      {
        tenantId: "t1",
        version: 1,
        profile: {
          ...DEFAULT_REVIEWS_PROFILE,
          publishPolicy: {
            ...DEFAULT_REVIEWS_PROFILE.publishPolicy,
            checks: { profanity: true, personal_info: true, spam_links: true },
          },
        },
      },
    ],
    [
      "profile export extra unknown screening check",
      (c: ReviewsAdminClient) => c.exportProfile(),
      {
        tenantId: "t1",
        version: 1,
        profile: {
          ...DEFAULT_REVIEWS_PROFILE,
          publishPolicy: {
            ...DEFAULT_REVIEWS_PROFILE.publishPolicy,
            checks: { ...DEFAULT_REVIEWS_PROFILE.publishPolicy.checks, unknown_check: true },
          },
        },
      },
    ],
    [
      "profile export richSnippetsStoreReviewsJsonLd true",
      (c: ReviewsAdminClient) => c.exportProfile(),
      {
        tenantId: "t1",
        version: 1,
        profile: {
          ...DEFAULT_REVIEWS_PROFILE,
          widgets: { ...DEFAULT_REVIEWS_PROFILE.widgets, richSnippetsStoreReviewsJsonLd: true },
        },
      },
    ],
    [
      "profile plan invalid change op",
      (c: ReviewsAdminClient) => c.planProfile(DEFAULT_REVIEWS_PROFILE),
      {
        tenantId: "t1",
        baseVersion: 1,
        planHash: "p1",
        changes: [{ path: "widgets.pageSize", op: "replace", before: 10, after: 20 }],
        desired: DEFAULT_REVIEWS_PROFILE,
      },
    ],
    [
      "integrity report unknown reason",
      (c: ReviewsAdminClient) => c.getIntegrityReport(),
      { ...INTEGRITY, reasons: ["mystery_gap"] },
    ],
    [
      "outbound webhook endpoint unknown topic",
      (c: ReviewsAdminClient) => c.listOutboundWebhooks(),
      wire({ endpoints: [{ ...WEBHOOK_ENDPOINT, topics: ["review.unknown"] }] }),
    ],
    [
      "draft AI reply unknown lint rule",
      (c: ReviewsAdminClient) => c.draftAiReply("r1"),
      {
        draftBody: "Thanks.",
        lint: { clean: false, hits: [{ rule: "snark", match: "meh" }] },
        requiresHumanApproval: true,
      },
    ],
    [
      "feed token rotation unknown channel",
      (c: ReviewsAdminClient) => c.rotateFeedToken("google_v2_4"),
      { channel: "amazon", token: "tok_1" },
    ],
  ])("rejects %s", async (_name, run, body) => {
    expect(await failure(run, 200, body)).toMatchObject(invalid);
  });

  it.each(["offer_changed", "order_inactive", "checks_not_passed", "order_already_rewarded"])(
    "reports the incentive refusal %s",
    async (reason) => {
      const result = { issued: false, reason };
      expect(await harness(200, result).client.issueIncentive("r1")).toEqual(result);
    },
  );

  it("still accepts pending state on issueIncentive and canonical values everywhere else", async () => {
    const issued = await harness(200, {
      issued: true,
      alreadyIssued: false,
      issuance: { ...ISSUANCE, state: "pending" },
    }).client.issueIncentive("r1");
    expect(issued.issued && issued.issuance.state).toBe("pending");

    const integrity = await harness(200, {
      ...INTEGRITY,
      sampleRecommended: true,
      countsRedacted: false,
      reasons: ["published_share_gap", "auto_publish_share_gap", "decision_time_gap"],
    }).client.getIntegrityReport();
    expect(integrity.reasons).toHaveLength(3);

    const draft = await harness(200, {
      draftBody: "Thanks.",
      lint: { clean: false, hits: [{ rule: "legal_threat", match: "lawsuit" }] },
      requiresHumanApproval: true,
    }).client.draftAiReply("r1");
    expect(draft.lint.hits[0]?.rule).toBe("legal_threat");
  });
});

describe("R13 P2-07 embedded config documents enforce schema, version, and resource keys", () => {
  const badDocs = [
    ["invalid schema", { ...CONFIG_DOC, schema: "archway.reviews.config.v2" }],
    ["invalid schema_version", { ...CONFIG_DOC, schema_version: "2" }],
    [
      "missing content_sha256",
      { schema: "archway.reviews.config.v1", schema_version: "1", resources: {} },
    ],
    ["short content_sha256", { ...CONFIG_DOC, content_sha256: "abc" }],
    ["whitespace content_sha256", { ...CONFIG_DOC, content_sha256: " " }],
    ["non-hex content_sha256", { ...CONFIG_DOC, content_sha256: "Z".repeat(64) }],
    ["uppercase hex content_sha256", { ...CONFIG_DOC, content_sha256: "A".repeat(64) }],
    ["unknown resource section", { ...CONFIG_DOC, resources: { billing: {} } }],
  ] as const;

  const targets: readonly [
    string,
    (c: ReviewsAdminClient) => Promise<unknown>,
    (doc: unknown) => unknown,
  ][] = [
    [
      "exportConfigV1.config",
      (c) => c.exportConfigV1(),
      (doc) => ({ revision: "cfg_0123456789abcdef", content_sha256: SHA, config: doc }),
    ],
    [
      "validateConfigV1.canonical",
      (c) => c.validateConfigV1(CONFIG_DOC),
      (doc) => ({ ...CONFIG_VALIDATION, canonical: doc }),
    ],
    [
      "diffConfigV1.desired",
      (c) => c.diffConfigV1(CONFIG_DOC),
      (doc) => ({ ...CONFIG_PLAN, desired: doc }),
    ],
    [
      "diffConfigV1.effective_desired",
      (c) => c.diffConfigV1(CONFIG_DOC),
      (doc) => ({ ...CONFIG_PLAN, effective_desired: doc }),
    ],
    [
      "applyConfigV1.config",
      (c) => c.applyConfigV1({ config: CONFIG_DOC }),
      (doc) => ({ ...APPLY_RECEIPT(true), config: doc }),
    ],
    [
      "applyConfigV1.rollback_snapshot",
      (c) => c.applyConfigV1({ config: CONFIG_DOC }),
      (doc) => ({ ...APPLY_RECEIPT(true), rollback_snapshot: doc }),
    ],
  ];

  for (const [field, run, wrap] of targets) {
    for (const [kind, badDoc] of badDocs) {
      it(`rejects ${field} with ${kind}`, async () => {
        expect(await failure(run, 200, wrap(badDoc))).toMatchObject(invalid);
      });
    }
  }

  it.each([
    [
      "exportConfigV1.content_sha256",
      (c: ReviewsAdminClient) => c.exportConfigV1(),
      { revision: "cfg_0123456789abcdef", content_sha256: "abc", config: CONFIG_DOC },
    ],
    [
      "validateConfigV1.content_sha256",
      (c: ReviewsAdminClient) => c.validateConfigV1(CONFIG_DOC),
      { ...CONFIG_VALIDATION, content_sha256: "Z".repeat(64) },
    ],
    [
      "applyConfigV1.content_sha256",
      (c: ReviewsAdminClient) => c.applyConfigV1({ config: CONFIG_DOC }),
      { ...APPLY_RECEIPT(true), content_sha256: " " },
    ],
  ])("R14 P2-05 rejects malformed envelope digest in %s", async (_name, run, body) => {
    expect(await failure(run, 200, body)).toMatchObject(invalid);
  });

  it("still accepts null canonical and valid embedded config documents", async () => {
    const validatedNull = await harness(200, {
      ...CONFIG_VALIDATION,
      canonical: null,
    }).client.validateConfigV1(CONFIG_DOC);
    expect(validatedNull.canonical).toBeNull();

    const validatedDoc = await harness(200, {
      ...CONFIG_VALIDATION,
      canonical: CONFIG_DOC,
    }).client.validateConfigV1(CONFIG_DOC);
    expect(validatedDoc.canonical).toEqual(CONFIG_DOC);

    const campaignsProfile = {
      tenantId: "t1",
      version: 2,
      profile: {
        ...DEFAULT_REVIEWS_PROFILE,
        requestPolicy: { ...DEFAULT_REVIEWS_PROFILE.requestPolicy, senderAdapter: "campaigns" },
      },
    };
    const decoded = await harness(200, campaignsProfile).client.exportProfile();
    expect(decoded.profile.requestPolicy.senderAdapter).toBe("campaigns");
  });
});
