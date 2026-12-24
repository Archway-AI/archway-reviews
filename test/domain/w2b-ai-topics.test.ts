import { describe, expect, it } from "vitest";
import {
  classifySentiment,
  decideInsightRefresh,
  INSIGHT_REFRESH,
  isTopicSlug,
  KEYWORD_TOPICS,
  MAX_PRODUCT_TOPICS,
  normalizeKeyword,
  parseModelTopics,
  rankTopics,
  refreshBackoffMs,
  selectTopics,
  topicPattern,
  topicSlug,
  withCriticalKeywordTopics,
  type ProductTopic,
} from "../../src/domain/ai-topics.ts";

function topic(slug: string, mentionCount: number, sentiment: ProductTopic["sentiment"]) {
  return {
    slug,
    label: slug,
    keywords: [slug],
    source: "keywords",
    mentionCount,
    positiveCount: sentiment === "positive" ? mentionCount : 0,
    criticalCount: sentiment === "positive" ? 0 : mentionCount,
    sampleReviewIds: [],
    sentiment,
  } satisfies ProductTopic;
}

describe("AI topic rules", () => {
  it("makes URL-safe slugs and whole-word, metacharacter-free patterns", () => {
    expect(topicSlug("Battery life")).toBe("battery-life");
    expect(topicSlug("  Fit & Feel!! ")).toBe("fit-feel");
    expect(topicSlug("Crème brûlée")).toBe("creme-brulee");
    expect(topicSlug("サイズ")).toMatch(/^t-[0-9a-f]{12}$/);
    expect(isTopicSlug(topicSlug("サイズ"))).toBe(true);
    for (const bad of ["", "-a", "a-", "a--b", "A", "a b", "x".repeat(49), 3])
      expect(isTopicSlug(bad)).toBe(false);
    expect(normalizeKeyword("  Runs   SMALL ")).toBe("runs small");
    expect(normalizeKeyword("doesn't fit")).toBe("doesn't fit");
    for (const bad of ["a.*b", "(x)", "a|b", "x\\m", "", " ", "x".repeat(41), 4])
      expect(normalizeKeyword(bad)).toBeNull();
    expect(topicPattern(["runs small", "tight"])).toBe("\\m(?:runs\\s+small|tight)\\M");
    for (const candidate of KEYWORD_TOPICS) {
      expect(isTopicSlug(candidate.slug)).toBe(true);
      for (const keyword of candidate.keywords) expect(normalizeKeyword(keyword)).toBe(keyword);
    }
  });

  it("derives sentiment from ratings and lets a ceiling only lower it", () => {
    expect(classifySentiment(9, 1)).toBe("positive");
    expect(classifySentiment(3, 1)).toBe("positive");
    expect(classifySentiment(5, 5)).toBe("mixed");
    expect(classifySentiment(2, 3)).toBe("negative");
    expect(classifySentiment(0, 4)).toBe("negative");
    expect(classifySentiment(10, 0, "mixed")).toBe("mixed");
    expect(classifySentiment(10, 0, "negative")).toBe("negative");
    // A ceiling never lifts a negative topic.
    expect(classifySentiment(0, 4, "positive")).toBe("negative");
    expect(classifySentiment(0, 4, "mixed")).toBe("negative");
  });

  it("keeps mixed and negative topics when praise is mentioned more often (FTC 465)", () => {
    const praise = Array.from({ length: 15 }, (_, i) => topic(`praise-${i}`, 100 - i, "positive"));
    const complaints = [topic("arrived-damaged", 2, "negative"), topic("runs-small", 1, "mixed")];
    const chosen = selectTopics([...praise, ...complaints]);
    expect(chosen).toHaveLength(MAX_PRODUCT_TOPICS);
    expect(chosen.map((t) => t.slug)).toEqual(
      expect.arrayContaining(["arrived-damaged", "runs-small"]),
    );
    // Most mentioned first, whatever the sentiment.
    expect(chosen.map((t) => t.mentionCount)).toEqual(
      chosen.map((t) => t.mentionCount).toSorted((a, b) => b - a),
    );
    // Every complaint is chosen before any praise, however often the praise is mentioned.
    const many = Array.from({ length: 8 }, (_, i) => topic(`issue-${i}`, 1, "negative"));
    const balanced = selectTopics([...praise, ...many]);
    expect(balanced.filter((t) => t.sentiment !== "positive")).toHaveLength(8);
    expect(balanced.filter((t) => t.sentiment === "positive").map((t) => t.slug)).toEqual([
      "praise-0",
      "praise-1",
      "praise-2",
      "praise-3",
    ]);
    expect(selectTopics(complaints)).toHaveLength(2);
  });

  it("adds keyword-list criticism the model left out", () => {
    const fromModel = [topic("fit", 40, "positive"), topic("color", 10, "positive")];
    const fromKeywords = [
      topic("runs-small", 9, "mixed"),
      topic("defects", 3, "negative"),
      topic("fit", 50, "mixed"),
      topic("quality", 30, "positive"),
    ];
    expect(withCriticalKeywordTopics(fromModel, fromKeywords).map((t) => t.slug)).toEqual([
      "fit",
      "color",
      "runs-small",
      "defects",
    ]);
  });

  it("never lets a positive model topic hide keyword-list complaints on the same slug (FTC 465)", () => {
    const shippingStats = (positiveCount: number, criticalCount: number) => [
      {
        slug: "shipping",
        mentionCount: positiveCount + criticalCount,
        positiveCount,
        criticalCount,
        sampleReviewIds: [],
      },
    ];
    // The model names "Shipping" but counts only "fast shipping", which every 5-star review says.
    const modelCandidates = parseModelTopics([
      { label: "Shipping", keywords: ["fast shipping"], sentiment: "positive" },
    ]);
    const [fastShipping] = rankTopics(modelCandidates ?? [], shippingStats(4, 0));
    // The keyword list counts every shipping mention, and most of them are complaints.
    const shippingLexicon = KEYWORD_TOPICS.filter((c) => c.slug === "shipping");
    const [complaints] = rankTopics(shippingLexicon, shippingStats(4, 6));
    expect(fastShipping).toMatchObject({
      slug: "shipping",
      sentiment: "positive",
      source: "model",
    });
    expect(complaints).toMatchObject({ slug: "shipping", sentiment: "negative" });
    if (!fastShipping || !complaints) throw new Error("no topics");

    expect(withCriticalKeywordTopics([fastShipping], [complaints])).toEqual([complaints]);
    // A mixed model topic does not hide a negative one either.
    const mixed = { ...fastShipping, sentiment: "mixed" as const };
    expect(withCriticalKeywordTopics([mixed], [complaints])).toEqual([complaints]);
    // A model topic as critical as the keyword one keeps the model's label and keywords.
    const negative = { ...fastShipping, sentiment: "negative" as const };
    expect(withCriticalKeywordTopics([negative], [complaints])).toEqual([negative]);
  });

  it("ranks candidates with database counts and drops unmentioned ones", () => {
    const ranked = rankTopics(
      [
        { slug: "fit", label: "Fit", keywords: ["fit"], ceiling: "positive", source: "keywords" },
        {
          slug: "noise",
          label: "Noise",
          keywords: ["noise"],
          ceiling: "positive",
          source: "keywords",
        },
        {
          slug: "runs-small",
          label: "Runs small",
          keywords: ["runs small"],
          ceiling: "mixed",
          source: "keywords",
        },
      ],
      [
        { slug: "fit", mentionCount: 4, positiveCount: 4, criticalCount: 0, sampleReviewIds: [] },
        { slug: "noise", mentionCount: 0, positiveCount: 0, criticalCount: 0, sampleReviewIds: [] },
        {
          slug: "runs-small",
          mentionCount: 7,
          positiveCount: 7,
          criticalCount: 0,
          sampleReviewIds: ["a", "b", "c", "d", "e", "f"],
        },
      ],
    );
    expect(ranked.map((t) => [t.slug, t.sentiment, t.mentionCount])).toEqual([
      ["runs-small", "mixed", 7],
      ["fit", "positive", 4],
    ]);
    expect(ranked[0]?.sampleReviewIds).toHaveLength(5);
  });

  it("parses model topics strictly and falls back on anything unusable", () => {
    expect(parseModelTopics(undefined)).toBeNull();
    expect(parseModelTopics("Fit")).toBeNull();
    expect(parseModelTopics([])).toBeNull();
    expect(parseModelTopics([{ label: "Visit shop.example.com", keywords: ["fit"] }])).toBeNull();
    expect(parseModelTopics([{ label: "<b>Fit</b>", keywords: ["fit"] }])).toBeNull();
    expect(parseModelTopics([{ label: "Fit", keywords: ["a.*"] }])).toBeNull();
    expect(
      parseModelTopics([{ label: "Fit", keywords: ["fit"], sentiment: "glowing" }]),
    ).toBeNull();
    // A label must name a subject, not judge it. Judging keywords are dropped.
    expect(parseModelTopics([{ label: "Excellent quality", keywords: ["quality"] }])).toBeNull();
    expect(parseModelTopics([{ label: "Fit", keywords: ["perfect fit", "love it"] }])).toBeNull();
    expect(parseModelTopics([{ label: "Fit", keywords: ["perfect fit", "fit"] }])).toEqual([
      { slug: "fit", label: "Fit", keywords: ["fit"], ceiling: "positive", source: "model" },
    ]);
    const parsed = parseModelTopics([
      { label: "Battery life", keywords: ["Battery", "battery", "charge"], sentiment: "negative" },
      { label: "Battery Life", keywords: ["battery"] },
      { label: "Comfort", keywords: ["comfy"] },
      { label: "x", keywords: ["x"] },
    ]);
    expect(parsed).toEqual([
      {
        slug: "battery-life",
        label: "Battery life",
        keywords: ["battery", "charge"],
        ceiling: "negative",
        source: "model",
      },
      {
        slug: "comfort",
        label: "Comfort",
        keywords: ["comfy"],
        ceiling: "positive",
        source: "model",
      },
    ]);
    expect(
      parseModelTopics(
        Array.from({ length: 40 }, (_, i) => ({ label: `Topic ${i}`, keywords: ["k"] })),
      ),
    ).toHaveLength(20);
  });

  it("paces the background refresh: quiet period, delta, cooldown and backoff", () => {
    const now = new Date("2026-12-24T12:00:00.000Z");
    const ago = (ms: number) => new Date(now.getTime() - ms);
    const base = {
      now,
      publishedCount: 5,
      inputHash: "h2",
      lastChangeAt: ago(INSIGHT_REFRESH.quietMs),
      state: {
        topicsInputHash: "h1",
        publishedCount: 4,
        refreshedAt: ago(INSIGHT_REFRESH.cooldownMs),
      },
      summaryInputHash: "h1",
      summaryAvailable: false,
    };
    expect(decideInsightRefresh(base)).toEqual({ kind: "refresh", summary: false });
    expect(decideInsightRefresh({ ...base, summaryAvailable: true })).toEqual({
      kind: "refresh",
      summary: true,
    });
    expect(decideInsightRefresh({ ...base, publishedCount: 2 })).toEqual({ kind: "settled" });
    expect(
      decideInsightRefresh({ ...base, state: { ...base.state, topicsInputHash: "h2" } }),
    ).toEqual({ kind: "settled" });
    // Fresh topics, stale summary, and a model: refresh the summary.
    expect(
      decideInsightRefresh({
        ...base,
        summaryAvailable: true,
        state: { ...base.state, topicsInputHash: "h2" },
      }),
    ).toEqual({ kind: "refresh", summary: true });
    expect(decideInsightRefresh({ ...base, lastChangeAt: ago(60_000) })).toEqual({ kind: "wait" });
    expect(decideInsightRefresh({ ...base, lastChangeAt: ago(60_000), publishedCount: 7 })).toEqual(
      { kind: "refresh", summary: false },
    );
    expect(
      decideInsightRefresh({
        ...base,
        state: { ...base.state, refreshedAt: ago(60_000) },
        publishedCount: 40,
      }),
    ).toEqual({ kind: "wait" });
    expect(
      decideInsightRefresh({ ...base, state: null, lastChangeAt: ago(0), publishedCount: 3 }),
    ).toEqual({
      kind: "refresh",
      summary: false,
    });
    expect(refreshBackoffMs(1)).toBe(INSIGHT_REFRESH.backoffBaseMs);
    expect(refreshBackoffMs(2)).toBe(2 * INSIGHT_REFRESH.backoffBaseMs);
    expect(refreshBackoffMs(50)).toBe(INSIGHT_REFRESH.backoffMaxMs);
  });
});
