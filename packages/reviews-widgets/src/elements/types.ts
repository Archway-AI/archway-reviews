// Data shapes shared by every storefront element. The API client parses responses into these
// types at the network boundary, so element code trusts them.

import type { WidgetAiSummary, WidgetAttributeSummary, WidgetFaqItem } from "../index.ts";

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
  { value: "with_media", label: "With photos & video" },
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
  readonly attribute: AttributeFilter | null;
}

export const DEFAULT_QUERY: ReviewQuery = {
  sort: DEFAULT_SORT,
  rating: null,
  withMedia: false,
  verifiedOnly: false,
  search: "",
  attribute: null,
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
  readonly url: string | null;
  readonly playbackUrl: string | null;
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
  readonly submittedAt: string;
  readonly replies: readonly { readonly body: string; readonly postedAt: string }[];
  readonly media: readonly ReviewMedia[];
  /** Reviewer profile answers, for example `Skin type: Dry`. */
  readonly reviewerAttributes: readonly { readonly label: string; readonly value: string }[];
  readonly helpfulCount: number;
  readonly unhelpfulCount: number;
}

/** Merchant display toggles from the public page. Insider and incentive labels ignore them. */
export interface DisplayConfig {
  readonly showVerifiedBadge: boolean;
  readonly showPhotos: boolean;
  readonly pageSize: number;
  readonly richSnippetsProductJsonLd: boolean;
}

export const DEFAULT_DISPLAY: DisplayConfig = {
  showVerifiedBadge: true,
  showPhotos: true,
  pageSize: 10,
  richSnippetsProductJsonLd: true,
};

export interface ReviewPage {
  readonly reviews: readonly Review[];
  readonly summary: RatingSummary;
  readonly nextCursor: string | null;
  readonly config: DisplayConfig;
}

export type AiSummary = WidgetAiSummary;
export type AttributeSummary = WidgetAttributeSummary;

export interface Question {
  readonly id: string;
  readonly body: string;
  readonly authorDisplayName: string | null;
  readonly createdAt: string | null;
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

export type CustomQuestionType = "text" | "textarea" | "select" | "radio" | "scale";

export interface CustomQuestion {
  readonly id: string;
  readonly label: string;
  readonly type: CustomQuestionType;
  readonly required: boolean;
  readonly options: readonly string[];
}

export interface ReviewSubmission {
  readonly productId: string;
  readonly rating: Star;
  readonly title: string | null;
  readonly body: string;
  readonly authorDisplayName: string;
  readonly email: string;
  readonly answers: readonly { readonly questionId: string; readonly value: string }[];
  /** Honeypot. Real shoppers never see or fill it. */
  readonly website: string;
}

export interface QuestionSubmission {
  readonly body: string;
  readonly authorDisplayName: string;
  readonly email: string;
  readonly website: string;
}

export type VoteDirection = "up" | "down";

export interface VoteCounts {
  readonly helpfulCount: number;
  readonly unhelpfulCount: number;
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
