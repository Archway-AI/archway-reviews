import {
  explicitStoreReview,
  hasImportDisclosure,
} from "../../../../../../src/domain/csv-vendors.ts";
import { hasControlChars } from "../../../../../../src/domain/content-rules.ts";
import {
  previewCsvExport,
  type CsvPreviewFormat,
  type CsvPreviewSummary,
  type CsvSkipReason,
} from "../../../../../../src/domain/csv-preview-shared.ts";
import { lintMerchantReply } from "../../../../../../src/domain/reply-lint.ts";

const checked = ["yotpo", "judgeme", "okendo"] as const satisfies readonly CsvPreviewFormat[];
export type CheckedSource = (typeof checked)[number];
export function canCheck(source: string | undefined): source is CheckedSource {
  return (checked as readonly string[]).includes(source ?? "");
}

export const warnings = {
  visibility: "Unclear publication status. New reviews need manual approval.",
  mapping: "Conflicting product or variant IDs. Fix these rows before importing.",
  skipped: "Incomplete review or unsupported rating. These rows will be skipped.",
  content: "Review text or reviewer name breaks the import rules. These rows will be skipped.",
  invalidDate: "Unreadable dates. These rows will be skipped.",
  ratingOnly:
    "Rating without review text. Counted in ratings when published and excluded from text feeds.",
  scoreConflict:
    "Review Score and Rating disagree. Correct both columns before importing these rows.",
  rating: "Use a whole number from one to five. Invalid scores are skipped.",
  date: "Missing dates. The import date will be used for new reviews.",
  repeat: "Repeated review IDs. Compare these rows with the first occurrence.",
  video: "Video links need a separate transfer.",
  disclosure:
    "Reviews with incentives or affiliations are held for disclosure checks before publication.",
  variant: "Verify source variant IDs against your catalog.",
  extra: "Tags do not transfer here. Check them separately.",
  emailOnly: "Email-only replies stay private. Importing them sends no email.",
  emailOnlyConflict:
    "Check conflicting or unclear email-only settings. These replies stay private.",
  reply: "Private or unconfirmed replies stay off the storefront.",
  store: "No product match key or explicit store marker. These rows will count as store reviews.",
};

/** Which note each skip reason the import reports goes under. */
const skipWarning = {
  invalid_rating: "skipped",
  incomplete_review: "skipped",
  invalid_content: "content",
  invalid_date: "invalidDate",
  score_conflict: "scoreConflict",
  product_conflict: "mapping",
  variant_conflict: "mapping",
} as const satisfies Record<CsvSkipReason, keyof typeof warnings>;

function issue() {
  return { count: 0, examples: [] as number[] };
}

/** The summary as an older or newer build of the import engine returns it. */
type PreviewSummary = Omit<
  CsvPreviewSummary,
  "pendingReviews" | "heldReviews" | "repliesDiscarded"
> &
  Partial<{
    pendingReviews: number;
    heldReviews: number;
    repliesDiscarded:
      | number
      | {
          readonly total: number;
          readonly rows: readonly { readonly rowIndex: number; readonly reason: string }[];
        };
    repliesDiscardedExamples: readonly { readonly rowIndex: number; readonly reason: string }[];
  }>;

export interface DiscardedReply {
  /** Zero-based among the data rows, as `skippedExamples` is. */
  readonly rowIndex: number;
  readonly reason: string;
}

/** Replies this file reads that the import refuses, counted here when the engine does not. */
interface LocalDiscards {
  count: number;
  public: number;
  private: number;
  examples: DiscardedReply[];
}

const MAX_DISCARDED_EXAMPLES = 5;
/** The import service's limit. Keep it equal to `MAX_REPLY_CHARS` in `src/service/importers.ts`. */
const MAX_REPLY_CHARS = 5000;

/** Why the import leaves this reply behind, or null when it keeps it. Mirrors the service. */
function refusedReply(body: string): string | null {
  if (body.length > MAX_REPLY_CHARS) return "reply_too_long";
  if (hasControlChars(body, true)) return "unreadable_characters";
  if (!lintMerchantReply(body).clean) return "breaks_reply_rules";
  return null;
}

/**
 * Where every review and reply goes. The one place that reads the engine's version: older
 * summaries have only `heldBackReviews`, which is shown as held with no pending count. Newer ones
 * split it into pending and held and count the discarded replies. Without a discarded count, the
 * replies this file found are used and taken out of the ready counts.
 */
export function routeReviews(
  summary: PreviewSummary,
  local: LocalDiscards = { count: 0, public: 0, private: 0, examples: [] },
) {
  const pending = summary.pendingReviews ?? null;
  const discarded = summary.repliesDiscarded;
  const counted = discarded !== undefined;
  const repliesDiscarded =
    typeof discarded === "number" ? discarded : (discarded?.total ?? local.count);
  const examples =
    typeof discarded === "object" && discarded !== null
      ? discarded.rows
      : (summary.repliesDiscardedExamples ?? local.examples);
  return {
    published: summary.publishedReviews,
    pending,
    held: summary.heldReviews ?? Math.max(0, summary.heldBackReviews - (pending ?? 0)),
    repliesPublic: summary.replies.public - (counted ? 0 : local.public),
    repliesPrivate: summary.replies.restricted - (counted ? 0 : local.private),
    repliesDiscarded,
    repliesDiscardedExamples: examples.slice(0, MAX_DISCARDED_EXAMPLES),
  };
}

/**
 * Keep counts and record numbers only. It reads the file with the same engine as the CLI and the
 * server preview, so the ready and skipped counts match theirs. Catalog resolution and
 * deduplication happen on the server.
 */
export async function checkFile(source: CheckedSource, text: string, signal: AbortSignal) {
  const issues = Object.fromEntries(Object.keys(warnings).map((key) => [key, issue()])) as Record<
    keyof typeof warnings,
    ReturnType<typeof issue>
  >;
  const ids = new Set<string>();
  let videos: string[] = [];
  let extras: string[] = [];
  let variants: string[] = [];
  let total = 0;
  const discards: LocalDiscards = { count: 0, public: 0, private: 0, examples: [] };
  function mark(key: keyof typeof warnings) {
    const item = issues[key];
    item.count++;
    if (item.examples.length < 3) item.examples.push(total);
  }
  const summary: PreviewSummary = await previewCsvExport(source, text, {
    maxTotalBytes: 20 * 1024 * 1024,
    signal,
    visit({ record, rowIndex, outcome }) {
      if (rowIndex === 0) {
        const headers = Object.keys(record);
        videos = headers.filter((key) => /video.*(url|link)|^videos?$/.test(key));
        variants = headers.filter((key) => /variant/.test(key));
        extras = headers.filter((key) => /^tags?$|^review_tags$/.test(key));
      }
      total = rowIndex + 1;
      if (hasImportDisclosure(record)) mark("disclosure");
      if (variants.some((key) => record[key])) mark("variant");
      if (videos.some((key) => record[key])) mark("video");
      if (extras.some((key) => record[key])) mark("extra");
      const score = (source === "yotpo" && record.review_score) || record.rating;
      if (!/^[1-5](?:\.0+)?$/.test(score ?? "")) mark("rating");
      if (outcome.kind === "skipped") {
        mark(skipWarning[outcome.reason]);
        return;
      }
      const { row } = outcome;
      if (row.visibilityUnconfirmed) mark("visibility");
      if (row.ratingOnly) mark("ratingOnly");
      if (row.sourceId) {
        if (ids.has(row.sourceId)) mark("repeat");
        ids.add(row.sourceId);
      }
      if (row.submittedAt.getTime() <= 0) mark("date");
      if (row.subjectKind === "store" && !explicitStoreReview(row.source, record)) mark("store");
      const refusal = row.replyBody?.trim() ? refusedReply(row.replyBody.trim()) : null;
      if (refusal) {
        discards.count++;
        discards[row.replyIsPublic ? "public" : "private"]++;
        if (discards.examples.length < MAX_DISCARDED_EXAMPLES)
          discards.examples.push({ rowIndex, reason: refusal });
      } else if (row.replyBody) {
        if (row.replyEmailOnly === "declared") mark("emailOnly");
        else if (row.replyEmailOnly === "conflict") mark("emailOnlyConflict");
        else if (!row.replyIsPublic) mark("reply");
      }
    },
  });
  const [one, two, three, four, five] = summary.stars;
  const routed = routeReviews(summary, discards);
  return {
    total: summary.totalRows,
    ready: summary.readyReviews,
    skipped: summary.skippedRows,
    skippedByReason: summary.skippedByReason,
    product: summary.productReviews,
    store: summary.storeReviews,
    published: routed.published,
    /** Null when the engine does not split pending from held. */
    pending: routed.pending,
    held: routed.held,
    stars: { 5: five, 4: four, 3: three, 2: two, 1: one },
    pictures: summary.photos,
    publicReplies: routed.repliesPublic,
    privateReplies: routed.repliesPrivate,
    repliesDiscarded: routed.repliesDiscarded,
    repliesDiscardedExamples: routed.repliesDiscardedExamples,
    claims: summary.verifiedBuyerClaims,
    /** Reviews that keep buyer answers, such as Okendo attributes or Yotpo custom fields. */
    attributes: summary.reviewsWithAttributes,
    hasStatus: summary.hasStatus,
    publishedStars: {
      product: [...summary.publishedStars.product],
      store: [...summary.publishedStars.store],
    },
    issues,
  };
}
