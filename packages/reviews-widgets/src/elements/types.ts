// Data shapes shared by every storefront element. The API client parses responses into these
// types at the network boundary, so element code trusts them.

import type { WidgetAiSummary, WidgetFaqItem } from "../index.ts";

export type Star = 1 | 2 | 3 | 4 | 5;
export const STARS: readonly Star[] = [5, 4, 3, 2, 1];

/** Shopper-chosen order. `most_recent` is the default so low ratings are never buried (FTC 16 CFR 465). */
export type Sort =
  "most_recent" | "most_helpful" | "highest_rating" | "lowest_rating" | "with_media";
export const SORTS: readonly { readonly value: Sort; readonly label: string }[] = [
  { value: "most_recent", label: "Most recent" },
  { value: "most_helpful", label: "Most helpful" },
  { value: "highest_rating", label: "Highest rating" },
  { value: "lowest_rating", label: "Lowest rating" },
  { value: "with_media", label: "Photos & videos first" },
];
export const DEFAULT_SORT: Sort = "most_recent";

/** Which reviews a list shows. `store` is shop-level reviews; `all` combines product and store. */
export type Scope = "product" | "store" | "all";

export interface AttributeFilter {
  readonly key: string;
  readonly value: string;
}

/** Everything a shopper can change in the toolbar. One value drives one API query. */
export interface ReviewQuery {
  readonly sort: Sort;
  readonly rating: Star | null;
  readonly withMedia: boolean;
  readonly verifiedOnly: boolean;
  readonly search: string;
  readonly variantId?: string;
  /** The first answer stays on the original API and filter-change contract. */
  readonly attribute: AttributeFilter | null;
  readonly attributes?: readonly AttributeFilter[];
  /** A W2-B topic slug from the product's topic chips. */
  readonly topic: string | null;
}

export const DEFAULT_QUERY: ReviewQuery = {
  sort: DEFAULT_SORT,
  rating: null,
  withMedia: false,
  verifiedOnly: false,
  search: "",
  variantId: "",
  attribute: null,
  attributes: [],
  topic: null,
};

export type Histogram = Readonly<Record<"1" | "2" | "3" | "4" | "5", number>>;

export interface RatingSummary {
  readonly count: number;
  readonly average: number | null;
  readonly histogram: Histogram;
  /** Present when the API reports it. Never guessed. */
  readonly verifiedCount?: number;
}

export interface RatingBadge {
  readonly count: number;
  readonly average: number | null;
}

export interface ReviewMedia {
  readonly id: string;
  readonly kind: "image" | "video";
  /** The original upload. For a video it may be an `.m3u8` HLS playlist or a progressive file. */
  readonly url: string | null;
  /** HLS playlist (`.m3u8`) for a video. */
  readonly playbackUrl: string | null;
  /** Progressive MP4 rendition, which every browser plays without HLS support. */
  readonly mp4Url?: string | null;
  readonly posterUrl: string | null;
  readonly width: number | null;
  readonly height: number | null;
}

export interface Review {
  readonly id: string;
  readonly subjectKind: "product" | "store";
  readonly productId: string | null;
  readonly productTitle: string | null;
  readonly productUrl: string | null;
  readonly rating: Star;
  readonly title: string | null;
  readonly body: string;
  readonly authorName: string | null;
  readonly verifiedBuyer: boolean;
  /** FTC material-connection label, for example `Employee` or `Affiliated`. Always shown. */
  readonly insiderLabel: string | null;
  /** FTC incentive disclosure. Always shown. */
  readonly incentiveDisclosed: boolean;
  /** The specific disclosure text when it is not the generic one, for example a free product (W2-D). */
  readonly incentiveText?: string;
  /**
   * Set when `title` and `body` are a machine translation (W2-A). The card says so and keeps the
   * unaltered original one click away (FTC 16 CFR 465).
   */
  readonly translation?: {
    readonly from: string;
    readonly title: string | null;
    readonly body: string;
  };
  readonly submittedAt: string;
  readonly replies: readonly { readonly body: string; readonly postedAt: string }[];
  readonly media: readonly ReviewMedia[];
  /** Reviewer profile answers, for example `Skin type: Dry`. */
  readonly reviewerAttributes: readonly { readonly label: string; readonly value: string }[];
  readonly helpfulYesCount: number;
  readonly helpfulNoCount: number;
}

/** Merchant display toggles from the public page. Insider and incentive labels ignore them. */
/**
 * The merchant's Studio theme from `config.theme`, already validated. Element attributes and page
 * CSS override every part of it.
 */
export interface StudioTheme {
  /** `--ar-*` declarations, `name:value` joined by `;`. */
  readonly vars: string;
  /** Dark palette declarations for the `auto` scheme, or "". */
  readonly darkVars: string;
  readonly colorScheme: "light" | "dark" | "auto";
  readonly layout: "list" | "grid" | "cards";
  readonly starStyle: StarShape;
}

export interface DisplayConfig {
  readonly showVerifiedBadge: boolean;
  readonly showPhotos: boolean;
  readonly pageSize: number;
  readonly richSnippetsProductJsonLd: boolean;
  readonly theme?: StudioTheme | null;
}

export const DEFAULT_DISPLAY: DisplayConfig = {
  showVerifiedBadge: true,
  showPhotos: true,
  pageSize: 10,
  richSnippetsProductJsonLd: true,
  theme: null,
};

export interface ReviewPage {
  readonly reviews: readonly Review[];
  readonly summary: RatingSummary;
  /** How many reviews the query's filters keep. Null when the API does not say. */
  readonly filteredCount: number | null;
  readonly nextCursor: string | null;
  readonly config: DisplayConfig;
}

export type AiSummary = WidgetAiSummary;

/** A W2-B smart topic chip. `slug` is the `topic` filter. */
export interface Topic {
  readonly slug: string;
  readonly label: string;
  readonly sentiment: "positive" | "mixed" | "negative";
  readonly mentionCount: number;
}

/** One buyer attribute rolled up over a product's published reviews. */
export interface AttributeSummary {
  readonly attributeKey: string;
  readonly label: string;
  /** Reviews that answered. Shares are of this, so multi-choice shares can add up past 100%. */
  readonly totalResponses: number;
  readonly averageScale: number | null;
  /** `value` is the stored answer text, so it is also the `attributeValue` filter. */
  readonly valueCounts: readonly { readonly value: string; readonly count: number }[];
  /** False for multi-choice: its stored text joins several options, so one option cannot filter. */
  readonly filterable: boolean;
}

/** The stored answer text for scale values 1 to 5, as the API writes it. */
export function scaleTexts(low: string, mid: string, high: string): string[] {
  return [low, `${low} – ${mid}`, mid, `${mid} – ${high}`, high];
}

export interface Question {
  readonly id: string;
  readonly body: string;
  readonly authorDisplayName: string | null;
  readonly submittedAt: string | null;
  readonly answers: readonly {
    /** `shopper` is any answer the API did not mark as the store or a verified buyer. */
    readonly authorKind: "merchant" | "verified_buyer" | "shopper";
    readonly authorDisplayName: string | null;
    readonly body: string;
  }[];
}

/**
 * Feeds the FAQPage helper. FAQ text carries no author badge, so only the fields it reads go
 * across. That keeps a `shopper` answer from being relabelled `verified_buyer` to fit the SSR type.
 */
export function toQaItem(question: Question): WidgetFaqItem {
  return { state: "published", body: question.body, answers: question.answers };
}

export interface GroupRollup {
  readonly publishedCount: number;
  readonly verifiedCount: number;
  readonly averageRating: number | null;
  readonly groupKeys: readonly string[];
  readonly includesCrossStoreShares: boolean;
}

interface QuestionBase {
  readonly attributeKey: string;
  readonly label: string;
  readonly helpText: string | null;
  readonly required: boolean;
}

/** A merchant custom question (W1-C `PublicQuestion`). The kind decides the control and the answer type. */
export type CustomQuestion =
  | (QuestionBase & {
      readonly kind: "scale_1_5";
      readonly lowLabel: string;
      readonly midLabel: string;
      readonly highLabel: string;
    })
  | (QuestionBase & {
      readonly kind: "single_choice" | "profile_attribute";
      readonly options: readonly string[];
    })
  | (QuestionBase & {
      readonly kind: "multi_choice";
      readonly options: readonly string[];
      readonly maxSelections: number;
    });

/** A scale answer is 1 to 5, a single choice is the option, a multi choice is the options. */
export type CustomAnswer = string | number | string[];

export interface ReviewSubmission {
  readonly productId: string;
  readonly rating: Star;
  readonly title: string | null;
  readonly body: string;
  readonly authorDisplayName: string;
  readonly email: string;
  /** Keyed by `attributeKey`. Unanswered questions are left out. */
  readonly customAnswers: Readonly<Record<string, CustomAnswer>>;
  /** Honeypot. Real shoppers never see or fill it. */
  readonly website: string;
}

export interface QuestionSubmission {
  /** A new UUID per question. Reuse it for a retry of the same submission. */
  readonly submissionId?: string;
  readonly body: string;
  /** Blank means "not given": the client leaves it out of the request. */
  readonly authorDisplayName: string;
  readonly email: string;
  readonly website: string;
}

export type HelpfulVote = "yes" | "no";

/** The review's counts after a vote. The response's `yourVote` echoes the request, so it is not kept. */
export interface VoteCounts {
  readonly helpfulYesCount: number;
  readonly helpfulNoCount: number;
}

/** One photo or video with the review it came from. The lightbox and gallery work on these. */
export interface MediaItem {
  readonly media: ReviewMedia;
  readonly review: Review;
}

export function mediaItems(reviews: readonly Review[]): MediaItem[] {
  return reviews.flatMap((review) => review.media.map((media) => ({ media, review })));
}

export type StarShape = "star" | "heart" | "circle";
export type ThemeMode = "light" | "dark" | "auto";
