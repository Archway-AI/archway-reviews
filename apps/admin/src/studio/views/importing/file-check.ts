import {
  hasImportDisclosure,
  normalizeJudgemeRecord,
  normalizeOkendoRecord,
  normalizeYotpoRecord,
} from "../../../../../../src/domain/csv-vendors.ts";
import { streamCsvRecords } from "../../../../../../src/domain/streaming-import.ts";

const formats = {
  yotpo: { normalize: normalizeYotpoRecord, status: ["review_status", "published", "status"] },
  judgeme: { normalize: normalizeJudgemeRecord, status: ["status", "curated"] },
  okendo: { normalize: normalizeOkendoRecord, status: ["status"] },
};
export type CheckedSource = keyof typeof formats;
export function canCheck(source: string | undefined): source is CheckedSource {
  return !!source && Object.hasOwn(formats, source);
}

export const warnings = {
  visibility: "Unclear publication status. New reviews need manual approval.",
  mapping: "Conflicting product or variant IDs. Fix these rows before importing.",
  skipped: "Incomplete review or unsupported rating. These rows will be skipped.",
  ratingOnly:
    "Rating without review text. Counted in ratings when published and excluded from text feeds.",
  scoreConflict:
    "Review Score and Rating disagree. Correct both columns before importing these rows.",
  rating: "Use a whole number from one to five. Invalid scores are skipped.",
  date: "Missing or invalid dates. The import date will be used for new reviews.",
  repeat: "Repeated review IDs. Compare these rows with the first occurrence.",
  video: "Video links need a separate transfer.",
  disclosure:
    "Reviews with incentives or affiliations are held for disclosure checks before publication.",
  variant: "Verify source variant IDs against your catalog. Transfer recommendations separately.",
  extra:
    "Check custom questions, attributes or tags separately. These fields do not transfer here.",
  emailOnly: "Email-only replies stay private. Importing them sends no email.",
  emailOnlyConflict:
    "Check conflicting or unclear email-only settings. These replies stay private.",
  reply: "Private or unconfirmed replies stay off the storefront.",
  store: "No product match key or explicit store marker. These rows will count as store reviews.",
};

function issue() {
  return { count: 0, examples: [] as number[] };
}

/** Keep counts and record numbers only. Catalog resolution and deduplication happen on the server. */
export async function checkFile(source: CheckedSource, text: string, signal: AbortSignal) {
  const { normalize, status } = formats[source];
  const issues = {
    visibility: issue(),
    mapping: issue(),
    skipped: issue(),
    rating: issue(),
    scoreConflict: issue(),
    ratingOnly: issue(),
    date: issue(),
    repeat: issue(),
    video: issue(),
    disclosure: issue(),
    variant: issue(),
    extra: issue(),
    emailOnly: issue(),
    emailOnlyConflict: issue(),
    reply: issue(),
    store: issue(),
  };
  const result = {
    total: 0,
    product: 0,
    store: 0,
    published: 0,
    held: 0,
    pictures: 0,
    publicReplies: 0,
    privateReplies: 0,
    claims: 0,
    hasStatus: false,
    publishedStars: { product: [0, 0, 0, 0, 0], store: [0, 0, 0, 0, 0] },
    issues,
  };
  const ids = new Set<string>();
  let videos: string[] = [];
  let extras: string[] = [];
  let variants: string[] = [];
  function mark(key: keyof typeof warnings) {
    const item = issues[key];
    item.count++;
    if (item.examples.length < 3) item.examples.push(result.total);
  }
  const rows = streamCsvRecords([text], {
    source: `import_${source}`,
    strictColumns: true,
    maxTotalBytes: 20 * 1024 * 1024,
  });
  for await (const { record } of rows) {
    if (result.total === 0) {
      const headers = Object.keys(record);
      result.hasStatus = status.some((field) => headers.includes(field));
      videos = headers.filter((key) => /video.*(url|link)|^videos?$/.test(key));
      variants = headers.filter((key) => /variant|recommend/.test(key));
      extras = headers.filter((key) =>
        /attribute|custom_?question|^tags?$|^review_tags$/.test(key),
      );
    }
    if (result.total > 0 && result.total % 1000 === 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
    signal.throwIfAborted();
    result.total++;
    if (hasImportDisclosure(record)) mark("disclosure");
    if (variants.some((key) => record[key])) mark("variant");
    if (videos.some((key) => record[key])) mark("video");
    if (extras.some((key) => record[key])) mark("extra");
    const score = (source === "yotpo" && record.review_score) || record.rating;
    if (!/^[1-5](?:\.0+)?$/.test(score ?? "")) mark("rating");
    const row = normalize(record);
    if (!row) {
      mark("skipped");
      continue;
    }
    if (row.scoreConflict) {
      mark("scoreConflict");
      continue;
    }
    if (row.productConflict || row.variantConflict) {
      mark("mapping");
      continue;
    }
    if (row.visibilityUnconfirmed) mark("visibility");
    if (row.ratingOnly) mark("ratingOnly");
    if (row.sourceId) {
      if (ids.has(row.sourceId)) mark("repeat");
      ids.add(row.sourceId);
    }
    if (row.submittedAt.getTime() <= 0) mark("date");
    if (
      row.subjectKind === "store" &&
      !(
        (source === "okendo" && record.handle?.toLowerCase() === "site_review") ||
        (source === "yotpo" &&
          (record.product_id?.toLowerCase() === "yotpo_site_reviews" ||
            /^site[ _]review$/i.test(record.review_type ?? "")))
      )
    )
      mark("store");
    result[row.subjectKind]++;
    result[row.sourceStatus === "published" ? "published" : "held"]++;
    if (row.sourceStatus === "published") {
      const stars = result.publishedStars[row.subjectKind];
      stars[row.rating - 1] = (stars[row.rating - 1] ?? 0) + 1;
    }
    result.pictures += row.imageUrls.length;
    if (row.vendorVerifiedClaim) result.claims++;
    if (row.replyBody) {
      result[row.replyIsPublic ? "publicReplies" : "privateReplies"]++;
      if (row.replyEmailOnly === "declared") mark("emailOnly");
      else if (row.replyEmailOnly === "conflict") mark("emailOnlyConflict");
      else if (!row.replyIsPublic) mark("reply");
    }
  }
  return result;
}
