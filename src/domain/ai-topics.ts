import { createHash } from "node:crypto";
import { isRecord } from "./policy.ts";
import { aiText } from "./qa-and-ai.ts";
import { lintMerchantReply } from "./reply-lint.ts";

/**
 * Product topics ("Fit", "Shipping", "Runs small") with smart filter chips.
 *
 * A model, or the keyword lexicon below when no model is configured, only proposes a topic: a
 * label and the keywords that mark a mention. The server counts the published reviews that
 * mention each topic and derives the sentiment from their star ratings, so a proposal can never
 * hide, shrink or soften a negative topic (FTC 16 CFR 465). A proposal may only lower the
 * sentiment a topic can show (`ceiling`), never raise it.
 */

export type TopicSentiment = "positive" | "mixed" | "negative";
export type TopicSource = "model" | "keywords";

export const MAX_PRODUCT_TOPICS = 12;
export const MAX_TOPIC_KEYWORDS = 8;
export const MAX_TOPIC_SAMPLE_REVIEWS = 5;
/** Most model proposals read from one response. Extra items are ignored. */
export const MAX_MODEL_TOPIC_CANDIDATES = 20;
/** Most recent published reviews a topic count reads. */
export const MAX_TOPIC_CORPUS = 5000;
/** A topic is shown as positive at this share of 4–5★ mentions, and negative at or below the other. */
export const POSITIVE_SHARE = 0.75;
export const NEGATIVE_SHARE = 0.4;

export interface TopicCandidate {
  readonly slug: string;
  readonly label: string;
  readonly keywords: readonly string[];
  /** The most favourable sentiment the topic may show. An issue such as "Runs small" stays below positive. */
  readonly ceiling: TopicSentiment;
  readonly source: TopicSource;
}

/** What the published corpus says about one candidate. Counts come from the database only. */
export interface TopicStats {
  readonly slug: string;
  readonly mentionCount: number;
  readonly positiveCount: number;
  readonly criticalCount: number;
  readonly sampleReviewIds: readonly string[];
}

export interface ProductTopic extends TopicStats {
  readonly label: string;
  readonly sentiment: TopicSentiment;
  readonly keywords: readonly string[];
  readonly source: TopicSource;
}

/** The shopper-facing view. Keywords and the source stay server-side. */
export interface PublicProductTopic {
  readonly slug: string;
  readonly label: string;
  readonly sentiment: TopicSentiment;
  readonly mentionCount: number;
  readonly sampleReviewIds: readonly string[];
}

const RANK: Readonly<Record<TopicSentiment, number>> = { negative: 0, mixed: 1, positive: 2 };
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const KEYWORD = /^[\p{L}\p{N}](?:[\p{L}\p{N}' -]{0,38}[\p{L}\p{N}])?$/u;

export function isTopicSlug(value: unknown): value is string {
  return typeof value === "string" && value.length <= 48 && SLUG.test(value);
}

/** A URL-safe slug. A label with no ASCII letters or digits gets a short digest instead. */
export function topicSlug(label: string): string {
  const ascii = label
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  return ascii || `t-${createHash("sha256").update(label).digest("hex").slice(0, 12)}`;
}

/** Lowercase letters, digits, spaces, apostrophes and hyphens only, 1–40 chars. Null otherwise. */
export function normalizeKeyword(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const keyword = raw.normalize("NFKC").toLowerCase().trim().replace(/\s+/g, " ");
  return KEYWORD.test(keyword) ? keyword : null;
}

/**
 * The PostgreSQL ARE pattern that marks a mention: any keyword as whole words, case-insensitive
 * with `~*`. Keywords pass `normalizeKeyword`, so none holds a regex metacharacter.
 */
export function topicPattern(keywords: readonly string[]): string {
  return `\\m(?:${keywords.map((keyword) => keyword.replace(/ /g, "\\s+")).join("|")})\\M`;
}

/** Sentiment from the ratings of the mentions, held at or below `ceiling`. */
export function classifySentiment(
  positiveCount: number,
  criticalCount: number,
  ceiling: TopicSentiment = "positive",
): TopicSentiment {
  const total = positiveCount + criticalCount;
  const share = total === 0 ? 0 : positiveCount / total;
  const derived: TopicSentiment =
    share >= POSITIVE_SHARE ? "positive" : share <= NEGATIVE_SHARE ? "negative" : "mixed";
  return RANK[derived] <= RANK[ceiling] ? derived : ceiling;
}

/** Combines candidates with their counts. A candidate no published review mentions is dropped. */
export function rankTopics(
  candidates: readonly TopicCandidate[],
  stats: readonly TopicStats[],
): ProductTopic[] {
  const bySlug = new Map(stats.map((s) => [s.slug, s]));
  const topics: ProductTopic[] = [];
  for (const candidate of candidates) {
    const s = bySlug.get(candidate.slug);
    if (!s || s.mentionCount < 1) continue;
    topics.push({
      slug: candidate.slug,
      label: candidate.label,
      keywords: candidate.keywords,
      source: candidate.source,
      mentionCount: s.mentionCount,
      positiveCount: s.positiveCount,
      criticalCount: s.criticalCount,
      sampleReviewIds: s.sampleReviewIds.slice(0, MAX_TOPIC_SAMPLE_REVIEWS),
      sentiment: classifySentiment(s.positiveCount, s.criticalCount, candidate.ceiling),
    });
  }
  return selectTopics(topics);
}

const byMentions = (a: ProductTopic, b: ProductTopic) =>
  b.mentionCount - a.mentionCount || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0);

/**
 * At most `MAX_PRODUCT_TOPICS`, most mentioned first. Mixed and negative topics are chosen
 * before any positive one (FTC 16 CFR 465): a criticism is never dropped to make room for praise.
 */
export function selectTopics(topics: readonly ProductTopic[]): ProductTopic[] {
  const sorted = topics.toSorted(byMentions);
  const chosen = new Set<string>();
  for (const pass of [false, true]) {
    for (const topic of sorted) {
      if (chosen.size >= MAX_PRODUCT_TOPICS) break;
      if ((topic.sentiment === "positive") === pass) chosen.add(topic.slug);
    }
  }
  return sorted.filter((t) => chosen.has(t.slug));
}

/**
 * The model's topics plus every mixed or negative keyword topic. The model chooses which topics
 * to propose and could leave a complaint out, or name a complaint's slug with narrower keywords
 * ("Shipping" for "fast shipping" only) that count just the praise. The keyword list's criticism,
 * counted from the same reviews, always stays in: on a shared slug the topic with the lower
 * sentiment wins (FTC 16 CFR 465).
 */
export function withCriticalKeywordTopics(
  modelTopics: readonly ProductTopic[],
  keywordTopics: readonly ProductTopic[],
): ProductTopic[] {
  const critical = new Map(
    keywordTopics.filter((t) => t.sentiment !== "positive").map((t) => [t.slug, t]),
  );
  const merged = modelTopics.map((model) => {
    const keyword = critical.get(model.slug);
    if (keyword === undefined) return model;
    critical.delete(model.slug);
    return RANK[keyword.sentiment] < RANK[model.sentiment] ? keyword : model;
  });
  return selectTopics([...merged, ...critical.values()]);
}

export function publicTopic(topic: ProductTopic): PublicProductTopic {
  return {
    slug: topic.slug,
    label: topic.label,
    sentiment: topic.sentiment,
    mentionCount: topic.mentionCount,
    sampleReviewIds: topic.sampleReviewIds,
  };
}

/**
 * Words that judge instead of naming a subject. A label must name what buyers talk about, because
 * the chip's sentiment mark comes from the ratings: "Excellent quality" on a negative chip would
 * mislead. A keyword with one would count only the praise or only the complaints of a topic.
 */
const EVALUATIVE_WORDS: ReadonlySet<string> = new Set([
  "amazing",
  "awesome",
  "awful",
  "bad",
  "best",
  "excellent",
  "fantastic",
  "flawless",
  "good",
  "great",
  "horrible",
  "incredible",
  "love",
  "loved",
  "outstanding",
  "perfect",
  "perfectly",
  "poor",
  "superb",
  "terrible",
  "wonderful",
  "worst",
]);

function isEvaluative(text: string): boolean {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}']+/u)
    .some((word) => EVALUATIVE_WORDS.has(word));
}

function modelCandidate(raw: unknown): TopicCandidate | null {
  if (!isRecord(raw)) return null;
  let label: string;
  try {
    label = aiText(raw.label, 2, 48);
  } catch {
    return null;
  }
  if (lintMerchantReply(label).hits.length > 0 || isEvaluative(label)) return null;
  if (!Array.isArray(raw.keywords) || raw.keywords.length < 1) return null;
  const keywords = [
    ...new Set(raw.keywords.slice(0, MAX_TOPIC_KEYWORDS).map(normalizeKeyword)),
  ].filter((k): k is string => k !== null && !isEvaluative(k));
  if (keywords.length === 0) return null;
  const sentiment = raw.sentiment;
  if (
    sentiment !== undefined &&
    sentiment !== "positive" &&
    sentiment !== "mixed" &&
    sentiment !== "negative"
  ) {
    return null;
  }
  return {
    slug: topicSlug(label),
    label,
    keywords,
    ceiling: sentiment ?? "positive",
    source: "model",
  };
}

/**
 * The model's proposals, or null when the field is missing, malformed or empty. An invalid item
 * is skipped. The caller falls back to `KEYWORD_TOPICS` on null, so a bad topic list never
 * blocks the summary.
 */
export function parseModelTopics(raw: unknown): TopicCandidate[] | null {
  if (!Array.isArray(raw)) return null;
  const seen = new Set<string>();
  const out: TopicCandidate[] = [];
  for (const item of raw.slice(0, MAX_MODEL_TOPIC_CANDIDATES)) {
    const candidate = modelCandidate(item);
    if (!candidate || seen.has(candidate.slug)) continue;
    seen.add(candidate.slug);
    out.push(candidate);
  }
  return out.length > 0 ? out : null;
}

function lexicon(
  slug: string,
  label: string,
  keywords: readonly string[],
  ceiling: TopicSentiment = "positive",
): TopicCandidate {
  return { slug, label, keywords, ceiling, source: "keywords" };
}

/**
 * The deterministic fallback when no model is configured. Labels are neutral, so the sentiment
 * the ratings give reads true either way. Sizing issues and defects never show as positive.
 */
export const KEYWORD_TOPICS: readonly TopicCandidate[] = [
  lexicon("fit", "Fit", ["fit", "fits", "fitting", "fitted"]),
  lexicon("true-to-size", "True to size", ["true to size", "fits true", "fits perfectly"]),
  lexicon(
    "runs-small",
    "Runs small",
    ["runs small", "too small", "size up", "sized up", "too tight", "snug"],
    "mixed",
  ),
  lexicon(
    "runs-large",
    "Runs large",
    ["runs large", "runs big", "too big", "too large", "size down", "too loose"],
    "mixed",
  ),
  lexicon("quality", "Quality", [
    "quality",
    "well made",
    "craftsmanship",
    "sturdy",
    "cheaply made",
  ]),
  lexicon("material", "Material", ["material", "fabric", "leather", "cotton", "stitching"]),
  lexicon("comfort", "Comfort", ["comfortable", "comfy", "comfort", "uncomfortable", "cozy"]),
  lexicon("durability", "Durability", [
    "durable",
    "durability",
    "lasted",
    "fell apart",
    "wore out",
  ]),
  lexicon("shipping", "Shipping", ["shipping", "delivery", "delivered", "arrived", "shipped"]),
  lexicon("packaging", "Packaging", ["packaging", "packaged", "wrapped", "box"]),
  lexicon("value", "Value", ["value", "price", "worth", "affordable", "expensive", "overpriced"]),
  lexicon("design", "Design", ["design", "style", "looks", "beautiful", "stylish"]),
  lexicon("color", "Color", ["color", "colour", "colors", "colours", "shade"]),
  lexicon("ease-of-use", "Ease of use", [
    "easy to use",
    "setup",
    "set up",
    "instructions",
    "assembly",
  ]),
  lexicon("customer-service", "Customer service", [
    "customer service",
    "customer support",
    "refund",
    "return",
    "exchange",
  ]),
  lexicon(
    "defects",
    "Defects",
    ["defective", "damaged", "broken", "faulty", "missing parts", "stopped working"],
    "mixed",
  ),
  lexicon("scent", "Scent", ["scent", "smell", "smells", "fragrance"]),
  lexicon("taste", "Taste", ["taste", "tastes", "flavor", "flavour", "delicious"]),
  lexicon("battery-life", "Battery life", ["battery", "battery life", "charge", "charging"]),
  lexicon("noise", "Noise", ["noise", "noisy", "quiet", "loud"]),
  lexicon("weight", "Weight", ["lightweight", "heavy", "weight", "weighs"]),
  lexicon("gift", "Gift", ["gift", "present", "gifted"]),
];

/** Background refresh pacing. */
export const INSIGHT_REFRESH = {
  minPublishedReviews: 3,
  /** Wait this long after the last review change, so a burst of reviews makes one refresh. */
  quietMs: 5 * 60_000,
  /** This many reviews published or removed since the last refresh skips the quiet wait. */
  deltaThreshold: 3,
  /** Shortest time between two refreshes of one product. */
  cooldownMs: 15 * 60_000,
  backoffBaseMs: 10 * 60_000,
  backoffMaxMs: 6 * 60 * 60_000,
} as const;

export interface InsightRefreshInput {
  readonly now: Date;
  readonly publishedCount: number;
  readonly inputHash: string;
  readonly lastChangeAt: Date;
  /** Null for a product never refreshed. */
  readonly state: {
    readonly topicsInputHash: string | null;
    readonly publishedCount: number;
    readonly refreshedAt: Date | null;
  } | null;
  /** The input hash of the stored AI summary, or null when there is none. */
  readonly summaryInputHash: string | null;
  /** A model is configured and the plan includes `qaAndAi`. */
  readonly summaryAvailable: boolean;
}

export type InsightRefreshDecision =
  /** Nothing to do for this change. The worker records the change as seen. */
  | { readonly kind: "settled" }
  /** Due later: in the quiet period or the cooldown. The worker looks again next tick. */
  | { readonly kind: "wait" }
  | { readonly kind: "refresh"; readonly summary: boolean };

export function decideInsightRefresh(input: InsightRefreshInput): InsightRefreshDecision {
  const { now, state } = input;
  if (input.publishedCount < INSIGHT_REFRESH.minPublishedReviews) return { kind: "settled" };
  const topicsStale = state?.topicsInputHash !== input.inputHash;
  const summaryStale = input.summaryAvailable && input.summaryInputHash !== input.inputHash;
  if (!topicsStale && !summaryStale) return { kind: "settled" };
  const sinceRefresh =
    state?.refreshedAt == null ? Infinity : now.getTime() - state.refreshedAt.getTime();
  if (sinceRefresh < INSIGHT_REFRESH.cooldownMs) return { kind: "wait" };
  const delta = Math.abs(input.publishedCount - (state?.publishedCount ?? 0));
  const quiet = now.getTime() - input.lastChangeAt.getTime() >= INSIGHT_REFRESH.quietMs;
  if (delta < INSIGHT_REFRESH.deltaThreshold && !quiet) return { kind: "wait" };
  return { kind: "refresh", summary: summaryStale };
}

export function refreshBackoffMs(failureCount: number): number {
  const exponent = Math.min(Math.max(failureCount - 1, 0), 10);
  return Math.min(INSIGHT_REFRESH.backoffBaseMs * 2 ** exponent, INSIGHT_REFRESH.backoffMaxMs);
}
