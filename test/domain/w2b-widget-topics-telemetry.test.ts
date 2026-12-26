import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createReviewsTelemetry,
  fetchProductReviews,
  fetchProductTopics,
  hydrateReviewsWidgets,
  renderReviewsWidgetSectionHtml,
  renderTopicChipsHtml,
  sessionCartAttribute,
  writeCartSessionAttribute,
  type HydratableWidgetElement,
  type ReviewsTelemetry,
  type ReviewsTelemetryStorage,
  type WidgetRatingSummary,
  type WidgetReviewItem,
  type WidgetTopic,
} from "../../packages/reviews-widgets/src/index.ts";

const XSS = '</script><script>alert("xss")</script>" onclick="alert(1)';
const ORIGIN = "https://reviews.example.com";
const REVIEW_UUID = "0a1b2c3d-1111-4222-8333-444455556666";
const OTHER_UUID = "9f8e7d6c-1111-4222-8333-444455556666";

const topics: readonly WidgetTopic[] = [
  { slug: "great-fit", label: "Great fit", sentiment: "positive", mentionCount: 42 },
  { slug: "runs-small", label: "Runs small", sentiment: "mixed", mentionCount: 9 },
  { slug: "arrived-damaged", label: "Arrived damaged", sentiment: "negative", mentionCount: 3 },
];

const summary: WidgetRatingSummary = {
  count: 3,
  average: 4.3333,
  histogram: { "1": 0, "2": 0, "3": 1, "4": 0, "5": 2 },
};

function review(overrides: Partial<WidgetReviewItem> = {}): WidgetReviewItem {
  return {
    id: REVIEW_UUID,
    subjectKind: "product",
    productId: "prod-1",
    rating: 5,
    title: "Great",
    body: "Loved it.",
    authorName: "Sam",
    verifiedBuyer: false,
    insiderLabel: null,
    incentiveDisclosed: false,
    language: "en",
    submittedAt: "2026-12-01T10:00:00.000Z",
    replies: [],
    media: [],
    ...overrides,
  };
}

const chipSlugs = (html: string) =>
  [...html.matchAll(/data-topic-slug="([^"]*)"/g)].map((match) => match[1]);

describe("renderTopicChipsHtml", () => {
  it("renders one pressable chip per topic with a glyph, label and count", () => {
    const html = renderTopicChipsHtml(topics, null);
    expect(
      html.startsWith('<nav class="archway-topic-chips" aria-label="Filter reviews by topic">'),
    ).toBe(true);
    expect(html).toContain(">✓ Great fit (42)</button>");
    expect(html).toContain(">~ Runs small (9)</button>");
    expect(html).toContain(">✗ Arrived damaged (3)</button>");
    expect(html.match(/<button type="button" class="archway-topic-chip"/g)).toHaveLength(3);
    expect(html).toContain('data-sentiment="positive"');
    expect(html).toContain('data-sentiment="mixed"');
    expect(html).toContain('data-sentiment="negative"');
    expect(html.match(/aria-pressed="false"/g)).toHaveLength(3);
    expect(html).not.toContain("All reviews");
  });

  it("gives the glyph an accessible meaning, so sentiment is not carried by a symbol alone", () => {
    const html = renderTopicChipsHtml(topics, null);
    expect(html).toContain('aria-label="Mostly positive: Great fit, 42 mentions"');
    expect(html).toContain('aria-label="Mixed: Runs small, 9 mentions"');
    expect(html).toContain('aria-label="Mostly negative: Arrived damaged, 3 mentions"');
    expect(renderTopicChipsHtml([{ ...topics[2]!, mentionCount: 1 }], null)).toContain(
      '1 mention"',
    );
  });

  it("marks the active topic pressed and leads with an All reviews chip", () => {
    const html = renderTopicChipsHtml(topics, "runs-small");
    expect(chipSlugs(html)).toEqual(["", "great-fit", "runs-small", "arrived-damaged"]);
    expect(html).toContain(
      '<button type="button" class="archway-topic-chip archway-topic-chip-all" data-topic-slug="" aria-pressed="false">All reviews</button>',
    );
    expect(html).toMatch(/data-topic-slug="runs-small"[^>]*aria-pressed="true"/);
    expect(html.match(/aria-pressed="true"/g)).toHaveLength(1);
  });

  it("never drops, reorders or hides a negative topic (FTC 16 CFR 465)", () => {
    const negativeFirst: readonly WidgetTopic[] = [
      { slug: "broke-fast", label: "Broke fast", sentiment: "negative", mentionCount: 1 },
      { slug: "scratches", label: "Scratches", sentiment: "negative", mentionCount: 2 },
      { slug: "great-fit", label: "Great fit", sentiment: "positive", mentionCount: 400 },
    ];
    for (const active of [null, "great-fit", "scratches"]) {
      const html = renderTopicChipsHtml(negativeFirst, active);
      const shown = chipSlugs(html).filter((slug) => slug !== "");
      expect(shown).toEqual(["broke-fast", "scratches", "great-fit"]);
      expect(html).toContain("✗ Broke fast (1)");
      expect(html).toContain("✗ Scratches (2)");
      expect(html).not.toMatch(/hidden|display:\s*none|style=/);
    }
    // Only negative topics: they still all render.
    const onlyNegative = renderTopicChipsHtml(negativeFirst.slice(0, 2), null);
    expect(chipSlugs(onlyNegative)).toEqual(["broke-fast", "scratches"]);
  });

  it("renders every topic it is given, past twelve, without trimming", () => {
    const many = Array.from({ length: 15 }, (_, index) => ({
      slug: `topic-${index}`,
      label: `Topic ${index}`,
      sentiment: index % 3 === 0 ? ("negative" as const) : ("positive" as const),
      mentionCount: index,
    }));
    expect(chipSlugs(renderTopicChipsHtml(many, null))).toHaveLength(15);
  });

  it("returns an empty string for an empty list, even with an active topic", () => {
    expect(renderTopicChipsHtml([], null)).toBe("");
    expect(renderTopicChipsHtml([], "great-fit")).toBe("");
  });

  it("escapes a hostile label, slug and sentiment", () => {
    const html = renderTopicChipsHtml(
      [{ slug: XSS, label: XSS, sentiment: XSS as never, mentionCount: 2 }],
      XSS,
    );
    expect(html).not.toContain("<script");
    expect(html).not.toContain('" onclick="');
    expect(html).not.toContain("</script>");
    expect(html).toContain("&lt;/script&gt;&lt;script&gt;alert(&quot;xss&quot;)");
  });

  it("counts defensively: a bad count renders as 0, a big one gets separators", () => {
    const html = renderTopicChipsHtml(
      [
        { slug: "a", label: "A", sentiment: "positive", mentionCount: Number.NaN },
        { slug: "b", label: "B", sentiment: "positive", mentionCount: 12345 },
      ],
      null,
    );
    expect(html).toContain("✓ A (0)");
    expect(html).toContain("✓ B (12,345)");
  });
});

describe("renderReviewsWidgetSectionHtml with topics", () => {
  const base = { subjectKind: "product" as const, summary, reviews: [review()] };

  it("is byte-identical without topics, with an empty list, or with only an active topic", () => {
    const plain = renderReviewsWidgetSectionHtml(base);
    expect(renderReviewsWidgetSectionHtml({ ...base, topics: [] })).toBe(plain);
    expect(renderReviewsWidgetSectionHtml({ ...base, activeTopic: null })).toBe(plain);
    expect(plain).not.toContain("archway-topic-chips");
  });

  it("puts the chips after the AI summary and attributes and just above the list", () => {
    const html = renderReviewsWidgetSectionHtml({
      ...base,
      aiSummary: {
        summaryText: "Fits well.",
        sourceReviewCount: 3,
        minRatingSeen: 3,
        maxRatingSeen: 5,
        positiveThemes: ["fit"],
        criticalThemes: [],
      },
      attributes: [
        {
          attributeKey: "fit",
          label: "Fit",
          totalResponses: 2,
          averageScale: 3,
          valueCounts: [],
        },
      ],
      topics,
    });
    const at = (needle: string) => html.indexOf(needle);
    expect(at("archway-ai-summary")).toBeGreaterThan(-1);
    expect(at("archway-attributes")).toBeGreaterThan(at("archway-ai-summary"));
    expect(at("archway-topic-chips")).toBeGreaterThan(at("archway-attributes"));
    expect(at('class="archway-reviews-list"')).toBeGreaterThan(at("archway-topic-chips"));
    expect(html.slice(at("</nav>") + "</nav>".length)).toMatch(
      /^<section class="archway-reviews-list">/,
    );
  });

  it.each([
    [
      "zh-TW",
      "依主題篩選評價",
      "全部評價",
      "尚無評價提及此主題。",
      "多數為負評",
      "意見不一",
      "多數為好評",
    ],
    [
      "zh-Hans-TW",
      "按话题筛选评价",
      "全部评价",
      "暂无评价提及此话题。",
      "多数为差评",
      "意见不一",
      "多数为好评",
    ],
  ] as const)(
    "localizes every chip and the empty state in %s without changing topic order",
    (locale, nav, all, empty, negative, mixed, positive) => {
      const ordered = [
        { ...topics[2]!, label: '<大> "A&B"', mentionCount: 1000 },
        topics[1]!,
        topics[0]!,
      ];
      const html = renderReviewsWidgetSectionHtml({
        ...base,
        locale,
        topics: ordered,
        reviews: [],
        activeTopic: "arrived-damaged",
      });
      expect(chipSlugs(html)).toEqual(["", "arrived-damaged", "runs-small", "great-fit"]);
      expect(html).toContain(`aria-label="${nav}"`);
      expect(html).toContain(`>${all}</button>`);
      expect(html).toContain(`>${empty}</p>`);
      expect(html).toContain(
        `aria-pressed="true" aria-label="${negative}：&lt;大&gt; &quot;A&amp;B&quot;，提及 1,000 次"`,
      );
      expect(html).toContain(`${mixed}：Runs small，提及 9 次`);
      expect(html).toContain(`${positive}：Great fit，提及 42 次`);
      expect(html).not.toContain("<大>");
      expect(html.match(/aria-description=/g)).toHaveLength(1);
      expect(html).toContain(`aria-description="${empty}"`);
      const populated = renderReviewsWidgetSectionHtml({
        ...base,
        locale,
        topics: ordered,
        activeTopic: "arrived-damaged",
      });
      expect(populated).toContain(renderTopicChipsHtml(ordered, "arrived-damaged", locale));
      expect(populated).not.toContain("aria-description=");
      expect(renderTopicChipsHtml(ordered, null, locale)).not.toContain(all);
    },
  );

  it("retains the existing fallback for other languages", () => {
    expect(renderTopicChipsHtml(topics, "runs-small", "fr")).toBe(
      renderTopicChipsHtml(topics, "runs-small"),
    );
  });

  it("says no reviews mention the topic, not that there are no reviews at all", () => {
    const html = renderReviewsWidgetSectionHtml({
      ...base,
      reviews: [],
      topics,
      activeTopic: "runs-small",
    });
    expect(html).toContain('aria-description="No reviews mention this topic yet."');
    expect(html).toContain('role="status">No reviews mention this topic yet.</p>');
    expect(html).not.toContain("No published reviews yet.");
    expect(html).toContain('data-topic-slug=""');
  });
});

function pageResponse(reviews: readonly WidgetReviewItem[], nextCursor: string | null = null) {
  return Response.json({ reviews, summary, nextCursor });
}

describe("fetchProductReviews topic filter", () => {
  it("adds topic to the query, with limit and cursor", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (url: string) => {
      urls.push(url);
      return pageResponse([review()]);
    }) as unknown as typeof fetch;
    const base = { apiOrigin: `${ORIGIN}/`, publicKey: "pk", productId: "p/1", fetchImpl };
    await fetchProductReviews({ ...base, topic: "runs-small", limit: 5, cursor: "c1" });
    await fetchProductReviews(base);
    expect(urls).toEqual([
      `${ORIGIN}/v1/pk/products/p%2F1/reviews?topic=runs-small&limit=5&cursor=c1`,
      `${ORIGIN}/v1/pk/products/p%2F1/reviews`,
    ]);
  });
});

describe("fetchProductTopics", () => {
  const wireTopic = (overrides: object = {}) => ({
    slug: "runs-small",
    label: "Runs small",
    sentiment: "mixed",
    mentionCount: 9,
    sampleReviewIds: [REVIEW_UUID],
    ...overrides,
  });
  const respond = (body: unknown, status = 200) =>
    (async () => Response.json(body, { status })) as unknown as typeof fetch;
  const run = (fetchImpl: typeof fetch) =>
    fetchProductTopics({ apiOrigin: ORIGIN, publicKey: "pk", productId: "p1", fetchImpl });

  it("calls the public topics route and returns plain topics in the order served", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      urls.push(url);
      expect(init?.headers).toEqual({ accept: "application/json" });
      return Response.json({
        topics: [wireTopic(), wireTopic({ slug: "great-fit", sentiment: "positive" })],
      });
    }) as unknown as typeof fetch;
    const got = await fetchProductTopics({
      apiOrigin: `${ORIGIN}/`,
      publicKey: "pk 1",
      productId: "gid://shopify/Product/9",
      fetchImpl,
    });
    expect(urls).toEqual([
      `${ORIGIN}/v1/public/pk%201/products/gid%3A%2F%2Fshopify%2FProduct%2F9/topics`,
    ]);
    expect(got).toEqual([
      { slug: "runs-small", label: "Runs small", sentiment: "mixed", mentionCount: 9 },
      { slug: "great-fit", label: "Runs small", sentiment: "positive", mentionCount: 9 },
    ]);
    expect(got[0]).not.toHaveProperty("sampleReviewIds");
  });

  it("returns [] for an empty list and accepts a zero count", async () => {
    expect(await run(respond({ topics: [] }))).toEqual([]);
    expect(await run(respond({ topics: [wireTopic({ mentionCount: 0 })] }))).toHaveLength(1);
  });

  it("accepts exactly twelve topics and rejects thirteen", async () => {
    const some = (n: number) =>
      Array.from({ length: n }, (_, index) => wireTopic({ slug: `topic-${index}` }));
    expect(await run(respond({ topics: some(12) }))).toHaveLength(12);
    expect(await run(respond({ topics: some(13) }))).toEqual([]);
  });

  it.each([
    ["an unknown sentiment", wireTopic({ sentiment: "angry" })],
    ["a missing sentiment", wireTopic({ sentiment: undefined })],
    ["a negative count", wireTopic({ mentionCount: -1 })],
    ["a fractional count", wireTopic({ mentionCount: 1.5 })],
    ["a string count", wireTopic({ mentionCount: "9" })],
    ["an uppercase slug", wireTopic({ slug: "Runs-Small" })],
    ["a slug with a trailing hyphen", wireTopic({ slug: "runs-" })],
    ["a slug with a double hyphen", wireTopic({ slug: "runs--small" })],
    ["a slug with a space", wireTopic({ slug: "runs small" })],
    ["an empty slug", wireTopic({ slug: "" })],
    ["a blank label", wireTopic({ label: "  " })],
    ["a numeric label", wireTopic({ label: 4 })],
    ["null", null],
    ["a string", "runs-small"],
  ])("returns [] for a topic with %s, dropping the whole list", async (_name, bad) => {
    expect(await run(respond({ topics: [wireTopic({ slug: "fine" }), bad] }))).toEqual([]);
  });

  it.each([
    ["a missing topics key", {}],
    ["topics as an object", { topics: {} }],
    ["a bare array", [wireTopic()]],
    ["null", null],
  ])("returns [] for %s", async (_name, body) => {
    expect(await run(respond(body))).toEqual([]);
  });

  it.each([404, 402, 500, 204])("fails open on HTTP %i", async (status) => {
    const fetchImpl = (async () =>
      new Response(status === 204 ? null : "{}", { status })) as unknown as typeof fetch;
    expect(await run(fetchImpl)).toEqual([]);
  });

  it("fails open on a network error, a bad body and an unsafe path", async () => {
    const down = (async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch;
    expect(await run(down)).toEqual([]);
    const notJson = (async () =>
      new Response("<html>", { status: 200 })) as unknown as typeof fetch;
    expect(await run(notJson)).toEqual([]);
    const spy = vi.fn(async () => Response.json({ topics: [wireTopic()] }));
    for (const [publicKey, productId] of [
      ["", "p"],
      ["pk", ""],
      ["..", "p"],
      ["pk", "a/../b"],
    ] as const) {
      expect(
        await fetchProductTopics({
          apiOrigin: ORIGIN,
          publicKey,
          productId,
          fetchImpl: spy as unknown as typeof fetch,
        }),
      ).toEqual([]);
    }
    expect(spy).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------------------------
// Telemetry
// ---------------------------------------------------------------------------------------------

const DAY = 24 * 60 * 60 * 1000;

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  const storage: ReviewsTelemetryStorage = {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
  };
  return { storage, data };
}

/** Bytes whose low six bits step 0, 1, 2, ... so the token is predictable. */
const countingBytes =
  (start = 0) =>
  (length: number) =>
    Uint8Array.from({ length }, (_, index) => start + index);
const SEQUENTIAL_TOKEN = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef";

interface Sent {
  readonly via: "beacon" | "fetch";
  readonly url: string;
  readonly json: { sessionToken: string; events: Record<string, string>[] };
  readonly contentType: string;
  readonly keepalive?: boolean;
}

/** A telemetry whose transport records what it sends. `beacon: false` forces the fetch path. */
function harness(
  options: {
    readonly beacon?: boolean | "refuse" | "throw";
    readonly storage?: ReviewsTelemetryStorage | null;
    readonly now?: () => number;
    readonly randomBytes?: (length: number) => Uint8Array;
    readonly fetchThrows?: boolean;
  } = {},
) {
  const sent: Sent[] = [];
  const beacon = options.beacon ?? true;
  const sendBeacon = (url: string, data: Blob): boolean => {
    if (beacon === "throw") throw new Error("beacon blocked");
    if (beacon === "refuse") return false;
    sent.push({
      via: "beacon",
      url,
      // The body is read below; a Blob is async to read, so the test reads `blobs`.
      json: { sessionToken: "", events: [] },
      contentType: data.type,
    });
    blobs.push(data);
    return true;
  };
  const blobs: Blob[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    if (options.fetchThrows) throw new Error("offline");
    const headers = init?.headers as Record<string, string>;
    sent.push({
      via: "fetch",
      url,
      json: JSON.parse(String(init?.body)) as Sent["json"],
      contentType: headers["content-type"] ?? "",
      ...(init?.keepalive !== undefined ? { keepalive: init.keepalive } : {}),
    });
    return new Response(null, { status: 204 });
  }) as unknown as typeof fetch;
  const telemetry = createReviewsTelemetry({
    apiOrigin: `${ORIGIN}/`,
    publicKey: "pk 1",
    storage: options.storage ?? null,
    sendBeacon: beacon === false ? undefined : sendBeacon,
    fetchImpl,
    now: options.now ?? (() => 1_000_000),
    randomBytes: options.randomBytes ?? countingBytes(),
  });
  /** Everything sent so far with beacon bodies decoded. */
  const delivered = async () =>
    Promise.all(
      sent.map(async (entry, index) => {
        if (entry.via === "fetch") return entry;
        const blob = blobs[index - sent.slice(0, index).filter((s) => s.via === "fetch").length];
        return { ...entry, json: JSON.parse(await blob!.text()) as Sent["json"] };
      }),
    );
  return { telemetry, sent, delivered };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("createReviewsTelemetry session token", () => {
  it("is 32 random url-safe characters from the injected source", () => {
    const { telemetry } = harness({ randomBytes: countingBytes() });
    expect(telemetry.sessionToken).toBe(SEQUENTIAL_TOKEN);
    expect(telemetry.sessionToken).toMatch(/^[A-Za-z0-9_-]{32}$/);
    const wrapped = harness({ randomBytes: countingBytes(250) }).telemetry.sessionToken;
    expect(wrapped).toMatch(/^[A-Za-z0-9_-]{32}$/);
  });

  it("uses crypto.getRandomValues by default and differs between sessions", () => {
    const make = () =>
      createReviewsTelemetry({ apiOrigin: ORIGIN, publicKey: "pk", storage: null }).sessionToken;
    const [a, b] = [make(), make()];
    expect(a).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(a).not.toBe(b);
  });

  it("persists as { token, expiresAt } under archway_rev_session and is reused", () => {
    const { storage, data } = memoryStorage();
    let now = 5 * DAY;
    const first = harness({ storage, now: () => now }).telemetry;
    expect(JSON.parse(data.get("archway_rev_session")!)).toEqual({
      token: first.sessionToken,
      expiresAt: 5 * DAY + 7 * DAY,
    });
    now += 3 * DAY;
    const second = harness({ storage, now: () => now, randomBytes: countingBytes(9) }).telemetry;
    expect(second.sessionToken).toBe(first.sessionToken);
  });

  it("slides: each visit pushes the expiry out another 7 days", () => {
    const { storage, data } = memoryStorage();
    let now = 0;
    const clock = () => now;
    const original = harness({ storage, now: clock }).telemetry.sessionToken;
    for (const day of [6, 12, 18]) {
      now = day * DAY;
      expect(
        harness({ storage, now: clock, randomBytes: countingBytes(7) }).telemetry.sessionToken,
      ).toBe(original);
      expect(JSON.parse(data.get("archway_rev_session")!).expiresAt).toBe((day + 7) * DAY);
    }
  });

  it("expires after 7 idle days and starts a fresh session", () => {
    const { storage, data } = memoryStorage();
    let now = 0;
    const original = harness({ storage, now: () => now }).telemetry.sessionToken;
    now = 7 * DAY - 1;
    expect(harness({ storage, now: () => now }).telemetry.sessionToken).toBe(original);
    now = 7 * DAY - 1 + 7 * DAY;
    const fresh = harness({ storage, now: () => now, randomBytes: countingBytes(20) }).telemetry;
    expect(fresh.sessionToken).not.toBe(original);
    expect(JSON.parse(data.get("archway_rev_session")!).token).toBe(fresh.sessionToken);
  });

  it("slides on use: events keep a long-open page's session alive, at most hourly", () => {
    const { storage, data } = memoryStorage();
    let now = 0;
    const { telemetry } = harness({ storage, now: () => now });
    const writes = vi.spyOn(storage, "setItem");
    now = 30 * 60 * 1000;
    telemetry.track("filter_used", "p1");
    expect(writes).not.toHaveBeenCalled();
    now = 2 * 60 * 60 * 1000;
    telemetry.track("filter_used", "p1");
    expect(writes).toHaveBeenCalledOnce();
    expect(JSON.parse(data.get("archway_rev_session")!).expiresAt).toBe(
      2 * 60 * 60 * 1000 + 7 * DAY,
    );
  });

  it.each([
    ["not JSON", "{{"],
    ["a bare string", '"abc"'],
    ["a short token", JSON.stringify({ token: "short", expiresAt: 9e15 })],
    ["a token with bad characters", JSON.stringify({ token: "!".repeat(32), expiresAt: 9e15 })],
    ["a missing expiry", JSON.stringify({ token: SEQUENTIAL_TOKEN })],
    ["a string expiry", JSON.stringify({ token: SEQUENTIAL_TOKEN, expiresAt: "9e15" })],
    ["an expired session", JSON.stringify({ token: SEQUENTIAL_TOKEN, expiresAt: 5 })],
  ])("replaces a stored session that is %s", (_name, raw) => {
    const { storage, data } = memoryStorage({ archway_rev_session: raw });
    const { telemetry } = harness({ storage, randomBytes: countingBytes(10) });
    expect(telemetry.sessionToken).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(telemetry.sessionToken).not.toBe(SEQUENTIAL_TOKEN);
    expect(JSON.parse(data.get("archway_rev_session")!).token).toBe(telemetry.sessionToken);
  });

  it("works without storage: the token just lasts one page", () => {
    const { telemetry } = harness({ storage: null });
    expect(telemetry.sessionToken).toHaveLength(32);
  });
});

describe("createReviewsTelemetry batching and delivery", () => {
  it("batches events and sends them together on flush, as text/plain via sendBeacon", async () => {
    const { telemetry, sent, delivered } = harness();
    telemetry.track("widget_viewed", "p1");
    telemetry.track("filter_used", "p1", { topic: "runs-small" });
    telemetry.track("review_clicked", "p1", { reviewId: REVIEW_UUID });
    expect(sent).toHaveLength(0);
    telemetry.flush();
    expect(sent).toHaveLength(1);
    const [only] = await delivered();
    expect(only).toMatchObject({
      via: "beacon",
      url: `${ORIGIN}/v1/pk%201/telemetry`,
      contentType: "text/plain",
    });
    expect(only!.json).toEqual({
      sessionToken: SEQUENTIAL_TOKEN,
      events: [
        { type: "widget_viewed", productId: "p1" },
        { type: "filter_used", productId: "p1", topic: "runs-small" },
        { type: "review_clicked", productId: "p1", reviewId: REVIEW_UUID },
      ],
    });
    // Nothing queued remains.
    telemetry.flush();
    expect(sent).toHaveLength(1);
  });

  it("flushes by itself after a short delay", () => {
    vi.useFakeTimers();
    const { telemetry, sent } = harness({ beacon: false });
    telemetry.track("qa_viewed", "p1");
    telemetry.track("qa_viewed", "p2");
    expect(sent).toHaveLength(0);
    vi.advanceTimersByTime(2000);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.json.events.map((e) => e.productId)).toEqual(["p1", "p2"]);
    vi.advanceTimersByTime(5000);
    expect(sent).toHaveLength(1);
  });

  it("sends at once when 20 events are queued, and splits larger backlogs into batches of 20", () => {
    const { telemetry, sent } = harness({ beacon: false });
    for (let i = 0; i < 19; i += 1) telemetry.track("review_clicked", "p1");
    expect(sent).toHaveLength(0);
    telemetry.track("review_clicked", "p1");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.json.events).toHaveLength(20);
    for (let i = 0; i < 25; i += 1) telemetry.track("review_clicked", "p1");
    telemetry.flush();
    expect(sent.map((s) => s.json.events.length)).toEqual([20, 20, 5]);
  });

  it("sends widget_viewed once per product per page", () => {
    const { telemetry, sent } = harness({ beacon: false });
    telemetry.track("widget_viewed", "p1");
    telemetry.track("widget_viewed", "p1");
    telemetry.track("widget_viewed", "p2");
    telemetry.track("widget_viewed", "p1");
    telemetry.track("review_clicked", "p1");
    telemetry.track("review_clicked", "p1");
    telemetry.flush();
    expect(sent[0]!.json.events.map((e) => `${e.type}:${e.productId}`)).toEqual([
      "widget_viewed:p1",
      "widget_viewed:p2",
      "review_clicked:p1",
      "review_clicked:p1",
    ]);
  });

  it("falls back to fetch with keepalive and text/plain when there is no sendBeacon", () => {
    const { telemetry, sent } = harness({ beacon: false });
    telemetry.track("media_opened", "p1", { reviewId: OTHER_UUID });
    telemetry.flush();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      via: "fetch",
      url: `${ORIGIN}/v1/pk%201/telemetry`,
      contentType: "text/plain",
      keepalive: true,
    });
    expect(sent[0]!.json).toEqual({
      sessionToken: SEQUENTIAL_TOKEN,
      events: [{ type: "media_opened", productId: "p1", reviewId: OTHER_UUID }],
    });
  });

  it("falls back to fetch when sendBeacon refuses or throws", () => {
    for (const beacon of ["refuse", "throw"] as const) {
      const { telemetry, sent } = harness({ beacon });
      telemetry.track("filter_used", "p1");
      telemetry.flush();
      expect(sent.map((s) => s.via)).toEqual(["fetch"]);
    }
  });

  it("uses the browser's sendBeacon when none is injected", () => {
    const calls: [string, Blob][] = [];
    const navigator = { sendBeacon: (url: string, data: Blob) => (calls.push([url, data]), true) };
    vi.stubGlobal("navigator", navigator);
    try {
      const telemetry = createReviewsTelemetry({
        apiOrigin: ORIGIN,
        publicKey: "pk",
        storage: null,
        fetchImpl: (() => {
          throw new Error("fetch must not run");
        }) as unknown as typeof fetch,
      });
      telemetry.track("qa_viewed", "p1");
      telemetry.flush();
      expect(calls).toHaveLength(1);
      expect(calls[0]![0]).toBe(`${ORIGIN}/v1/pk/telemetry`);
      expect(calls[0]![1].type).toBe("text/plain");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("sends only ids, the token and a topic slug: no personal data", async () => {
    const { telemetry, delivered } = harness();
    telemetry.track("filter_used", "gid://shopify/Product/9", { topic: "runs-small" });
    telemetry.track("review_clicked", "gid://shopify/Product/9", { reviewId: REVIEW_UUID });
    telemetry.flush();
    const [only] = await delivered();
    const body = JSON.stringify(only!.json);
    expect(Object.keys(only!.json).toSorted()).toEqual(["events", "sessionToken"]);
    for (const event of only!.json.events) {
      expect(
        Object.keys(event).every((key) => ["type", "productId", "reviewId", "topic"].includes(key)),
      ).toBe(true);
    }
    expect(body).not.toMatch(/@|email|name|ip|agent|referrer|href/i);
  });

  it("leaves out a reviewId that is not a UUID and a topic that is not a slug, keeping the event", () => {
    const { telemetry, sent } = harness({ beacon: false });
    telemetry.track("review_clicked", "p1", { reviewId: "r1" });
    telemetry.track("filter_used", "p1", { topic: "Not A Slug" });
    telemetry.track("filter_used", "p1", { topic: XSS });
    telemetry.flush();
    expect(sent[0]!.json.events).toEqual([
      { type: "review_clicked", productId: "p1" },
      { type: "filter_used", productId: "p1" },
      { type: "filter_used", productId: "p1" },
    ]);
  });

  it("ignores events with an unknown type or no product, and sends nothing for an empty queue", () => {
    const { telemetry, sent } = harness({ beacon: false });
    telemetry.track("page_exit" as never, "p1");
    telemetry.track("filter_used", "");
    telemetry.track("filter_used", undefined as never);
    telemetry.track("filter_used", "x".repeat(513));
    telemetry.flush();
    expect(sent).toHaveLength(0);
  });
});

describe("createReviewsTelemetry never throws", () => {
  it("survives storage that throws on read and write", () => {
    const storage: ReviewsTelemetryStorage = {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };
    const { telemetry, sent } = harness({ storage, beacon: false });
    expect(telemetry.sessionToken).toHaveLength(32);
    expect(() => telemetry.track("widget_viewed", "p1")).not.toThrow();
    expect(() => telemetry.flush()).not.toThrow();
    expect(sent).toHaveLength(1);
  });

  it("survives a throwing localStorage getter", () => {
    vi.stubGlobal(
      "localStorage",
      new Proxy(
        {},
        {
          get() {
            throw new Error("access denied");
          },
        },
      ),
    );
    try {
      const telemetry = createReviewsTelemetry({ apiOrigin: ORIGIN, publicKey: "pk" });
      expect(telemetry.sessionToken).toHaveLength(32);
      expect(() => telemetry.track("filter_used", "p1")).not.toThrow();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("survives sendBeacon and fetch that both fail", () => {
    const { telemetry } = harness({ beacon: "throw", fetchThrows: true });
    expect(() => {
      telemetry.track("filter_used", "p1");
      telemetry.flush();
    }).not.toThrow();
  });

  it("survives a fetch whose promise rejects without an unhandled rejection", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const telemetry = createReviewsTelemetry({
        apiOrigin: ORIGIN,
        publicKey: "pk",
        storage: null,
        sendBeacon: undefined,
        fetchImpl: (async () => {
          throw new Error("network down");
        }) as unknown as typeof fetch,
      });
      telemetry.track("filter_used", "p1");
      telemetry.flush();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("survives a random source that throws or returns too few bytes, and then sends nothing", () => {
    for (const randomBytes of [
      () => {
        throw new Error("no entropy");
      },
      () => new Uint8Array(4),
    ]) {
      const { telemetry, sent } = harness({ randomBytes, beacon: false });
      expect(telemetry.sessionToken).toBe("");
      expect(() => {
        telemetry.track("widget_viewed", "p1");
        telemetry.flush();
      }).not.toThrow();
      expect(sent).toHaveLength(0);
    }
  });

  it("sends nothing for an unsafe public key", () => {
    const sent: unknown[] = [];
    const telemetry = createReviewsTelemetry({
      apiOrigin: ORIGIN,
      publicKey: "..",
      storage: null,
      sendBeacon: undefined,
      fetchImpl: (async (...args: unknown[]) => sent.push(args)) as unknown as typeof fetch,
    });
    telemetry.track("filter_used", "p1");
    telemetry.flush();
    expect(sent).toHaveLength(0);
  });
});

describe("sessionCartAttribute", () => {
  it("returns the cart attribute that carries the session back with the order", () => {
    const { telemetry } = harness();
    expect(sessionCartAttribute(telemetry)).toEqual({
      key: "_archway_rev_session",
      value: SEQUENTIAL_TOKEN,
    });
    expect(sessionCartAttribute({ sessionToken: "abc" })).toEqual({
      key: "_archway_rev_session",
      value: "abc",
    });
  });
});

// ---------------------------------------------------------------------------------------------
// Hydrator
// ---------------------------------------------------------------------------------------------

type Listener = (event: { target?: unknown }) => void;

interface FakeTarget {
  getAttribute(name: string): string | null;
  closest(selector: string): FakeTarget | null;
  readonly tagName?: string;
}

/**
 * A fake element for click delegation. `closest` honours the few selectors the hydrator uses,
 * walking `chain` from the target outwards. Each link is `{ attrs, tag }`.
 */
function target(
  ...chain: readonly {
    readonly attrs?: Record<string, string>;
    readonly tag?: string;
    readonly cls?: string;
  }[]
): FakeTarget {
  const build = (index: number): FakeTarget => {
    const link = chain[index] ?? {};
    return {
      getAttribute: (name) => link.attrs?.[name] ?? null,
      ...(link.tag ? { tagName: link.tag } : {}),
      closest: (selector) => {
        for (let i = index; i < chain.length; i += 1) {
          const candidate = chain[i] ?? {};
          const matches = selector.split(",").some((part) => {
            const want = part.trim();
            if (want.startsWith("[") && want.endsWith("]")) {
              return candidate.attrs?.[want.slice(1, -1)] !== undefined;
            }
            if (want.startsWith(".")) return candidate.cls === want.slice(1);
            if (want.includes(".")) {
              const [tag, cls] = want.split(".");
              return candidate.tag?.toLowerCase() === tag && candidate.cls === cls;
            }
            return candidate.tag?.toLowerCase() === want;
          });
          if (matches) return build(i);
        }
        return null;
      },
    };
  };
  return build(0);
}

const chip = (slug: string) => target({ attrs: { "data-topic-slug": slug } });
const reviewItem = (id: string) => ({
  attrs: { id: `review-${id}` },
  tag: "ARTICLE",
  cls: "archway-review-item",
});

interface FakeHost extends HydratableWidgetElement {
  fire(target: unknown): void;
  focused: string[];
}

function fakeHost(ssr = "", config: object = { publicKey: "pk", productId: "p1", limit: 2 }) {
  const listeners: Listener[] = [];
  const host: FakeHost = {
    innerHTML: ssr,
    focused: [],
    getAttribute: (name) =>
      name === "data-archway-reviews-config" ? JSON.stringify(config) : null,
    querySelector: (selector) => {
      const match = /^\[data-topic-slug="([^"]+)"\]$/.exec(selector);
      if (!match) return null;
      return {
        outerHTML: "",
        focus: () => host.focused.push(match[1]!),
      };
    },
    addEventListener: (type, listener) => {
      if (type === "click") listeners.push(listener);
    },
    fire: (clicked) => {
      for (const listener of listeners) listener({ target: clicked });
    },
  };
  return host;
}

/** A fake storefront API: records every request and answers per route. */
function fakeApi(
  answer: {
    readonly topics?: () => Response | Promise<Response>;
    readonly reviews?: (
      topic: string | null,
      cursor: string | null,
    ) => Response | Promise<Response>;
  } = {},
) {
  const requests: { path: string; query: URLSearchParams; method: string }[] = [];
  const fetchImpl = (async (input: string, init?: RequestInit) => {
    const url = new URL(String(input));
    requests.push({
      path: url.pathname,
      query: url.searchParams,
      method: init?.method ?? "GET",
    });
    if (url.pathname.endsWith("/telemetry")) return new Response(null, { status: 204 });
    if (url.pathname.endsWith("/topics")) {
      return (
        answer.topics?.() ??
        Response.json({
          topics: topics.map((topic) => ({ ...topic, sampleReviewIds: [] })),
        })
      );
    }
    const topic = url.searchParams.get("topic");
    const cursor = url.searchParams.get("cursor");
    return (
      answer.reviews?.(topic, cursor) ??
      pageResponse([review({ id: REVIEW_UUID, body: topic ? `About ${topic}` : "All of them" })])
    );
  }) as unknown as typeof fetch;
  const reviewRequests = () => requests.filter((request) => request.path.endsWith("/reviews"));
  return { fetchImpl, requests, reviewRequests };
}

const settle = async () => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

function trackedTelemetry() {
  const events: { type: string; productId: string; extra?: unknown }[] = [];
  const telemetry: ReviewsTelemetry = {
    sessionToken: "s".repeat(32),
    track: (type, productId, extra) => void events.push({ type, productId, extra }),
    flush: () => undefined,
  };
  return { telemetry, events };
}

async function hydrate(
  host: HydratableWidgetElement,
  api: ReturnType<typeof fakeApi>,
  telemetry?: ReviewsTelemetry | false,
) {
  return hydrateReviewsWidgets({
    root: { querySelectorAll: () => [host] },
    apiOrigin: ORIGIN,
    fetchImpl: api.fetchImpl,
    ...(telemetry !== undefined ? { telemetry } : {}),
  });
}

describe("hydrateReviewsWidgets topics", () => {
  it("fetches topics beside the first page and renders the chips above the list", async () => {
    const api = fakeApi();
    const host = fakeHost();
    expect(await hydrate(host, api, false)).toBe(1);

    expect(api.requests.map((request) => request.path)).toEqual([
      "/v1/pk/products/p1/reviews",
      "/v1/public/pk/products/p1/topics",
    ]);
    expect(api.requests[0]!.query.get("topic")).toBeNull();
    expect(chipSlugs(host.innerHTML)).toEqual(["great-fit", "runs-small", "arrived-damaged"]);
    expect(host.innerHTML.indexOf("archway-topic-chips")).toBeLessThan(
      host.innerHTML.indexOf("archway-reviews-list"),
    );
    expect(host.innerHTML).toContain("All of them");
    expect(host.innerHTML).not.toContain("All reviews");
  });

  it("starts both requests before either answers, so topics add no round trip", async () => {
    let releasePage!: () => void;
    let releaseTopics!: () => void;
    const gate = (set: (release: () => void) => void) =>
      new Promise<void>((resolve) => set(resolve));
    const started: string[] = [];
    const pageGate = gate((release) => (releasePage = release));
    const topicsGate = gate((release) => (releaseTopics = release));
    const fetchImpl = (async (input: string) => {
      started.push(new URL(input).pathname);
      if (input.endsWith("/topics")) {
        await topicsGate;
        return Response.json({ topics: [{ ...topics[0], sampleReviewIds: [] }] });
      }
      await pageGate;
      return pageResponse([review()]);
    }) as unknown as typeof fetch;
    const host = fakeHost();
    const done = hydrateReviewsWidgets({
      root: { querySelectorAll: () => [host] },
      apiOrigin: ORIGIN,
      fetchImpl,
      telemetry: false,
    });
    await settle();
    expect(started).toEqual(["/v1/pk/products/p1/reviews", "/v1/public/pk/products/p1/topics"]);
    releaseTopics();
    releasePage();
    await done;
    expect(chipSlugs(host.innerHTML)).toEqual(["great-fit"]);
  });

  it.each([
    ["a 404 (no AI plan)", () => new Response("{}", { status: 404 })],
    ["a network error", () => Promise.reject(new TypeError("Failed to fetch"))],
    ["a malformed body", () => Response.json({ topics: [{ slug: "BAD" }] })],
    ["an empty list", () => Response.json({ topics: [] })],
  ])("renders the reviews with no chips after %s", async (_name, topicsAnswer) => {
    const host = fakeHost();
    await hydrate(host, fakeApi({ topics: topicsAnswer }), false);
    expect(host.innerHTML).toContain("All of them");
    expect(host.innerHTML).not.toContain("archway-topic-chips");
  });

  it("filters by a chip click, tracks filter_used with the topic, and marks the chip pressed", async () => {
    const api = fakeApi();
    const host = fakeHost();
    const { telemetry, events } = trackedTelemetry();
    await hydrate(host, api, telemetry);

    host.fire(chip("runs-small"));
    await settle();

    expect(api.reviewRequests().map((r) => r.query.get("topic"))).toEqual([null, "runs-small"]);
    expect(api.reviewRequests()[1]!.query.get("limit")).toBe("2");
    expect(host.innerHTML).toContain("About runs-small");
    expect(chipSlugs(host.innerHTML)).toEqual(["", "great-fit", "runs-small", "arrived-damaged"]);
    expect(host.innerHTML).toMatch(/data-topic-slug="runs-small"[^>]*aria-pressed="true"/);
    expect(events).toEqual([
      { type: "widget_viewed", productId: "p1", extra: undefined },
      { type: "filter_used", productId: "p1", extra: { topic: "runs-small" } },
    ]);
  });

  it("switches from one topic to another, and never drops a negative topic while filtering", async () => {
    const api = fakeApi();
    const host = fakeHost();
    await hydrate(host, api, false);
    host.fire(chip("great-fit"));
    await settle();
    host.fire(chip("arrived-damaged"));
    await settle();
    expect(api.reviewRequests().map((r) => r.query.get("topic"))).toEqual([
      null,
      "great-fit",
      "arrived-damaged",
    ]);
    expect(host.innerHTML).toContain("About arrived-damaged");
    expect(host.innerHTML).toContain("✗ Arrived damaged (3)");
    expect(chipSlugs(host.innerHTML)).toContain("arrived-damaged");
  });

  it("clears the filter with the All reviews chip, and again by pressing the active chip", async () => {
    const api = fakeApi();
    const host = fakeHost();
    const { telemetry, events } = trackedTelemetry();
    await hydrate(host, api, telemetry);

    host.fire(chip("runs-small"));
    await settle();
    host.fire(chip(""));
    await settle();
    expect(api.reviewRequests().map((r) => r.query.get("topic"))).toEqual([
      null,
      "runs-small",
      null,
    ]);
    expect(host.innerHTML).toContain("All of them");
    expect(host.innerHTML).not.toContain("All reviews");
    expect(host.innerHTML).not.toContain('aria-pressed="true"');

    host.fire(chip("great-fit"));
    await settle();
    host.fire(chip("great-fit"));
    await settle();
    expect(api.reviewRequests().map((r) => r.query.get("topic"))).toEqual([
      null,
      "runs-small",
      null,
      "great-fit",
      null,
    ]);
    expect(
      events.filter((event) => event.type === "filter_used").map((event) => event.extra),
    ).toEqual([{ topic: "runs-small" }, undefined, { topic: "great-fit" }, undefined]);
  });

  it("keeps the active topic when loading more", async () => {
    const api = fakeApi({
      reviews: (topic, cursor) =>
        pageResponse(
          [review({ body: `${topic ?? "all"}:${cursor ?? "first"}` })],
          cursor ? null : "next-1",
        ),
    });
    const host = fakeHost();
    await hydrate(host, api, false);
    expect(host.innerHTML).toContain('data-next-cursor="next-1"');

    host.fire(chip("runs-small"));
    await settle();
    expect(host.innerHTML).toContain("runs-small:first");
    host.fire(target({ attrs: { "data-next-cursor": "next-1" } }));
    await settle();

    const last = api.reviewRequests().at(-1)!;
    expect(last.query.get("topic")).toBe("runs-small");
    expect(last.query.get("cursor")).toBe("next-1");
    expect(host.innerHTML).toContain("runs-small:next-1");
    expect(chipSlugs(host.innerHTML)).toContain("");
  });

  it("returns focus to the chip after the list repaints", async () => {
    const host = fakeHost();
    await hydrate(host, fakeApi(), false);
    host.fire(chip("runs-small"));
    await settle();
    host.fire(chip(""));
    await settle();
    expect(host.focused).toEqual(["runs-small", "runs-small"]);
  });

  it("keeps the page and the previous filter when a filter request fails", async () => {
    let failing = false;
    const api = fakeApi({
      reviews: (topic) =>
        failing && topic === "runs-small"
          ? new Response("{}", { status: 500 })
          : pageResponse([review({ body: topic ? `About ${topic}` : "All of them" })]),
    });
    const host = fakeHost();
    await hydrate(host, api, false);
    const before = host.innerHTML;
    failing = true;
    host.fire(chip("runs-small"));
    await settle();
    expect(host.innerHTML).toBe(before);

    // The failed topic is not stuck as active: the next valid choice filters normally.
    failing = false;
    host.fire(chip("great-fit"));
    await settle();
    expect(host.innerHTML).toContain("About great-fit");
    expect(api.reviewRequests().at(-1)!.query.get("topic")).toBe("great-fit");
  });

  it("shows only the latest filter when responses arrive out of order", async () => {
    let releaseSlow!: () => void;
    const slow = new Promise<void>((resolve) => (releaseSlow = resolve));
    const api = fakeApi({
      reviews: async (topic) => {
        if (topic === "great-fit") await slow;
        return pageResponse([review({ body: `About ${topic ?? "all"}` })]);
      },
    });
    const host = fakeHost();
    await hydrate(host, api, false);
    host.fire(chip("great-fit"));
    host.fire(chip("runs-small"));
    await settle();
    expect(host.innerHTML).toContain("About runs-small");
    releaseSlow();
    await settle();
    expect(host.innerHTML).toContain("About runs-small");
    expect(host.innerHTML).not.toContain("About great-fit");
  });

  it("ignores a chip whose slug is not a valid slug", async () => {
    const api = fakeApi();
    const host = fakeHost();
    await hydrate(host, api, false);
    host.fire(chip('"><img src=x onerror=alert(1)>'));
    await settle();
    expect(api.reviewRequests()).toHaveLength(1);
  });

  it("renders chip markup with a hostile label escaped", async () => {
    const api = fakeApi({
      topics: () =>
        Response.json({
          topics: [{ slug: "ok", label: XSS, sentiment: "negative", mentionCount: 1 }],
        }),
    });
    const host = fakeHost();
    await hydrate(host, api, false);
    expect(host.innerHTML).toContain("archway-topic-chips");
    expect(host.innerHTML).not.toContain("<script>alert");
    expect(host.innerHTML).not.toContain('" onclick="');
  });

  it("keeps the SSR group badge, JSON-LD, AI summary, attributes and Q&A while filtering", async () => {
    const ssr = renderReviewsWidgetSectionHtml({
      subjectKind: "product",
      summary,
      reviews: [review()],
      group: {
        averageRating: 4.5,
        reviewCount: 10,
        variantCount: 2,
        includesCrossStoreShares: false,
      },
      jsonLd: { productName: "P", productUrl: "https://shop.example.com/p", productId: "prod-1" },
      aiSummary: {
        summaryText: "Fits well.",
        sourceReviewCount: 3,
        minRatingSeen: 3,
        maxRatingSeen: 5,
        positiveThemes: ["fit"],
        criticalThemes: ["sizing"],
      },
      attributes: [
        { attributeKey: "fit", label: "Fit", totalResponses: 2, averageScale: 3, valueCounts: [] },
      ],
      qa: [
        {
          id: "q1",
          state: "published",
          body: "Does it shrink?",
          authorDisplayName: "Pat",
          answers: [{ authorKind: "merchant", authorDisplayName: "Shop", body: "No." }],
        },
      ],
      topics,
    });
    const host = fakeHost(ssr.replace(/^<section[^>]*>/, "").replace(/<\/section>$/, ""));
    await hydrate(host, fakeApi(), false);
    host.fire(chip("runs-small"));
    await settle();

    expect(host.innerHTML).toContain("archway-reviews-group-badge");
    expect(host.innerHTML).toContain('<section class="archway-ai-summary">');
    expect(host.innerHTML).toContain("archway-attributes");
    expect(host.innerHTML).toContain('<section class="archway-qa">');
    expect(host.innerHTML.match(/<script type="application\/ld\+json">/g)).toHaveLength(2);
    expect(host.innerHTML.match(/class="archway-topic-chips"/g)).toHaveLength(1);
    const html = host.innerHTML;
    expect(html.indexOf("archway-attributes")).toBeLessThan(html.indexOf("archway-topic-chips"));
  });

  it("does not stop hydration when the topics request never settles into valid JSON", async () => {
    const api = fakeApi({ topics: () => new Response("not json", { status: 200 }) });
    const host = fakeHost();
    expect(await hydrate(host, api, false)).toBe(1);
    expect(host.innerHTML).toContain("All of them");
  });
});

describe("hydrateReviewsWidgets telemetry", () => {
  it("tracks widget_viewed once, after the first render", async () => {
    const { telemetry, events } = trackedTelemetry();
    const host = fakeHost();
    const order: string[] = [];
    telemetry.track = (type) => {
      order.push(`${type}:${host.innerHTML.includes("All of them") ? "rendered" : "blank"}`);
    };
    await hydrate(host, fakeApi(), telemetry);
    expect(order).toEqual(["widget_viewed:rendered"]);
    expect(events).toEqual([]);
  });

  it("tracks media_opened with the review id for data-media-id and for the list's img and video", async () => {
    const { telemetry, events } = trackedTelemetry();
    const host = fakeHost();
    await hydrate(host, fakeApi(), telemetry);
    events.length = 0;

    host.fire(target({ attrs: { "data-media-id": "m1" } }, reviewItem(REVIEW_UUID)));
    host.fire(target({ tag: "IMG" }, reviewItem(REVIEW_UUID)));
    host.fire(target({ tag: "VIDEO" }, reviewItem(OTHER_UUID)));
    host.fire(target({ attrs: { "data-media-id": "m2" } }));

    expect(events).toEqual([
      { type: "media_opened", productId: "p1", extra: { reviewId: REVIEW_UUID } },
      { type: "media_opened", productId: "p1", extra: { reviewId: REVIEW_UUID } },
      { type: "media_opened", productId: "p1", extra: { reviewId: OTHER_UUID } },
      { type: "media_opened", productId: "p1", extra: undefined },
    ]);
  });

  it("tracks review_clicked for a click inside a review item", async () => {
    const { telemetry, events } = trackedTelemetry();
    const host = fakeHost();
    await hydrate(host, fakeApi(), telemetry);
    events.length = 0;
    host.fire(target({ tag: "P" }, reviewItem(REVIEW_UUID)));
    host.fire(target(reviewItem(OTHER_UUID)));
    expect(events).toEqual([
      { type: "review_clicked", productId: "p1", extra: { reviewId: REVIEW_UUID } },
      { type: "review_clicked", productId: "p1", extra: { reviewId: OTHER_UUID } },
    ]);
  });

  it("tracks qa_viewed once per page for clicks inside the Q&A section", async () => {
    const { telemetry, events } = trackedTelemetry();
    const host = fakeHost();
    await hydrate(host, fakeApi(), telemetry);
    events.length = 0;
    host.fire(target({ tag: "H4" }, { cls: "archway-qa", tag: "SECTION" }));
    host.fire(target({ tag: "P" }, { cls: "archway-qa", tag: "SECTION" }));
    expect(events).toEqual([{ type: "qa_viewed", productId: "p1", extra: undefined }]);
  });

  it("tracks nothing for clicks elsewhere, on chips (beyond filter_used) or on Load more", async () => {
    const { telemetry, events } = trackedTelemetry();
    const host = fakeHost();
    await hydrate(host, fakeApi({ reviews: () => pageResponse([review()], "n") }), telemetry);
    events.length = 0;
    host.fire(target({ tag: "DIV" }));
    host.fire(null);
    host.fire(target({ attrs: { "data-next-cursor": "n" } }));
    await settle();
    expect(events).toEqual([]);
  });

  it("creates a tracker by default when the page has crypto, posting text/plain beacons", async () => {
    const api = fakeApi();
    const beacons: { url: string; body: Blob }[] = [];
    vi.stubGlobal("navigator", {
      sendBeacon: (url: string, body: Blob) => (beacons.push({ url, body }), true),
    });
    try {
      const host = fakeHost();
      await hydrateReviewsWidgets({
        root: { querySelectorAll: () => [host] },
        apiOrigin: ORIGIN,
        fetchImpl: api.fetchImpl,
      });
      host.fire(chip("runs-small"));
      await settle();
      // The default tracker batches, so nothing leaves until its flush.
      expect(beacons).toHaveLength(0);
      await new Promise((resolve) => setTimeout(resolve, 700));
      expect(beacons).toHaveLength(1);
      expect(beacons[0]!.url).toBe(`${ORIGIN}/v1/pk/telemetry`);
      expect(beacons[0]!.body.type).toBe("text/plain");
      const sent = JSON.parse(await beacons[0]!.body.text()) as {
        sessionToken: string;
        events: { type: string; productId: string; topic?: string }[];
      };
      expect(sent.sessionToken).toMatch(/^[A-Za-z0-9_-]{32}$/);
      expect(sent.events).toEqual([
        { type: "widget_viewed", productId: "p1" },
        { type: "filter_used", productId: "p1", topic: "runs-small" },
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("sends no beacons when telemetry is false", async () => {
    const api = fakeApi();
    const host = fakeHost();
    await hydrate(host, api, false);
    host.fire(chip("runs-small"));
    host.fire(target(reviewItem(REVIEW_UUID)));
    await settle();
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(api.requests.filter((request) => request.path.endsWith("/telemetry"))).toEqual([]);
  });

  it("creates no tracker when the page has no crypto.getRandomValues", async () => {
    vi.stubGlobal("crypto", undefined);
    try {
      const api = fakeApi();
      const host = fakeHost();
      await hydrate(host, api);
      host.fire(chip("runs-small"));
      await settle();
      await new Promise((resolve) => setTimeout(resolve, 700));
      expect(api.requests.filter((request) => request.path.endsWith("/telemetry"))).toEqual([]);
      expect(host.innerHTML).toContain("About runs-small");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("never stops hydration or filtering when the tracker throws", async () => {
    const telemetry: ReviewsTelemetry = {
      sessionToken: "s".repeat(32),
      track: () => {
        throw new Error("tracker bug");
      },
      flush: () => {
        throw new Error("tracker bug");
      },
    };
    const api = fakeApi();
    const host = fakeHost();
    expect(await hydrate(host, api, telemetry)).toBe(1);
    expect(() => {
      host.fire(chip("runs-small"));
      host.fire(target(reviewItem(REVIEW_UUID)));
    }).not.toThrow();
    await settle();
    expect(host.innerHTML).toContain("About runs-small");
  });

  it("never lets a click handler throw into the page", async () => {
    const host = fakeHost();
    await hydrate(host, fakeApi(), false);
    const hostile = {
      getAttribute: () => {
        throw new Error("boom");
      },
      closest: () => {
        throw new Error("boom");
      },
    };
    expect(() => host.fire(hostile)).not.toThrow();
  });
});

describe("cart session attribute", () => {
  /** A fetch that answers the cart route with `answer(n)` (or throws) and delegates the rest. */
  function cartFetch(answer: (n: number) => number | "throw") {
    const api = fakeApi();
    const cart: { url: string; init: RequestInit }[] = [];
    const fetchImpl = (async (input: string, init?: RequestInit) => {
      if (String(input).startsWith("/cart/")) {
        cart.push({ url: String(input), init: init ?? {} });
        const result = answer(cart.length);
        if (result === "throw") throw new Error("network down");
        return new Response("{}", { status: result });
      }
      return api.fetchImpl(input, init);
    }) as unknown as typeof fetch;
    return { fetchImpl, cart };
  }

  const run = (host: HydratableWidgetElement, fetchImpl: typeof fetch, extra: object = {}) =>
    hydrateReviewsWidgets({
      root: { querySelectorAll: () => [host] },
      apiOrigin: ORIGIN,
      fetchImpl,
      telemetry: trackedTelemetry().telemetry,
      ...extra,
    });

  it("writes once on the first interaction and not on a view", async () => {
    const { fetchImpl, cart } = cartFetch(() => 200);
    const host = fakeHost();
    await run(host, fetchImpl);
    await settle();
    expect(cart).toHaveLength(0);
    host.fire(chip("runs-small"));
    await settle();
    expect(cart).toHaveLength(1);
  });

  it("posts to the relative cart URL with the underscore attribute", async () => {
    const { fetchImpl, cart } = cartFetch(() => 200);
    const host = fakeHost();
    await run(host, fetchImpl);
    host.fire(target(reviewItem(REVIEW_UUID)));
    await settle();
    expect(cart[0]!.url).toBe("/cart/update.js");
    expect(cart[0]!.init.method).toBe("POST");
    expect(cart[0]!.init.credentials).toBe("same-origin");
    expect(cart[0]!.init.headers).toEqual({ "content-type": "application/json" });
    expect(JSON.parse(String(cart[0]!.init.body))).toEqual({
      attributes: { _archway_rev_session: "s".repeat(32) },
    });
  });

  it("does not write a second time after success", async () => {
    const { fetchImpl, cart } = cartFetch(() => 200);
    const host = fakeHost();
    await run(host, fetchImpl);
    host.fire(chip("runs-small"));
    await settle();
    host.fire(target(reviewItem(REVIEW_UUID)));
    await settle();
    expect(cart).toHaveLength(1);
  });

  it("retries on a later interaction after a non-2xx answer", async () => {
    const { fetchImpl, cart } = cartFetch((n) => (n === 1 ? 422 : 200));
    const host = fakeHost();
    await run(host, fetchImpl);
    host.fire(chip("runs-small"));
    await settle();
    host.fire(target(reviewItem(REVIEW_UUID)));
    await settle();
    host.fire(target(reviewItem(OTHER_UUID)));
    await settle();
    expect(cart).toHaveLength(2);
  });

  it("does not write when cartAttribution is false, telemetry is off or the token is empty", async () => {
    const { fetchImpl, cart } = cartFetch(() => 200);
    const hostA = fakeHost();
    await run(hostA, fetchImpl, { cartAttribution: false });
    hostA.fire(chip("runs-small"));
    const hostB = fakeHost();
    await run(hostB, fetchImpl, { telemetry: false });
    hostB.fire(chip("runs-small"));
    const hostC = fakeHost();
    const empty = trackedTelemetry().telemetry;
    await run(hostC, fetchImpl, { telemetry: { ...empty, sessionToken: "" } });
    hostC.fire(chip("runs-small"));
    await settle();
    expect(cart).toHaveLength(0);
  });

  it("does not throw out of the hydrator when fetch throws", async () => {
    const { fetchImpl, cart } = cartFetch(() => "throw");
    const host = fakeHost();
    expect(await run(host, fetchImpl)).toBe(1);
    expect(() => host.fire(chip("runs-small"))).not.toThrow();
    await settle();
    expect(cart).toHaveLength(1);
    expect(host.innerHTML).toContain("About runs-small");
  });

  it("writeCartSessionAttribute uses the storage flag and skips an empty token or missing fetch", async () => {
    const { storage, data } = memoryStorage();
    const { fetchImpl, cart } = cartFetch(() => 200);
    const options = { sessionToken: "t".repeat(32), fetchImpl, storage };
    expect(await writeCartSessionAttribute(options)).toBe(true);
    expect(data.get(`archway_rev_cart:${"t".repeat(32)}`)).toBe("1");
    expect(await writeCartSessionAttribute(options)).toBe(true);
    expect(cart).toHaveLength(1);
    expect(await writeCartSessionAttribute({ ...options, sessionToken: "" })).toBe(false);
    vi.stubGlobal("fetch", undefined);
    try {
      expect(await writeCartSessionAttribute({ sessionToken: "u".repeat(32), storage })).toBe(
        false,
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
