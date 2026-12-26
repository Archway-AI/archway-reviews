import {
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
  skipped: "Missing text or unusable rating. These rows will be skipped.",
  rating: "The rating will be read as a whole number. Check the original score.",
  date: "Missing or invalid dates. The import date will be used for new reviews.",
  repeat: "Repeated review IDs. Compare these rows with the first occurrence.",
  video: "Video links need a separate transfer.",
  disclosure: "Check incentive or gifted-product disclosures. Transfer them before publishing.",
  variant: "Verify variant and recommendation data separately. This file maps to parent products.",
  extra:
    "Check custom questions, attributes or tags separately. These fields do not transfer here.",
  reply: "Reply visibility is missing. The importer assumes the reply is public.",
  store: "No product match key or explicit store marker. These rows will count as store reviews.",
};

function issue() {
  return { count: 0, examples: [] as number[] };
}

/** Keep counts and record numbers only. Catalog resolution and deduplication happen on the server. */
export async function checkFile(source: CheckedSource, text: string, signal: AbortSignal) {
  const { normalize, status } = formats[source];
  const issues = {
    skipped: issue(),
    rating: issue(),
    date: issue(),
    repeat: issue(),
    video: issue(),
    disclosure: issue(),
    variant: issue(),
    extra: issue(),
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
  let disclosures: string[] = [];
  let variants: string[] = [];
  function mark(key: keyof typeof warnings) {
    const item = issues[key];
    item.count++;
    if (item.examples.length < 3) item.examples.push(result.total);
  }
  const rows = streamCsvRecords([text], { strictColumns: true, maxTotalBytes: 20 * 1024 * 1024 });
  for await (const { headers, record } of rows) {
    if (result.total === 0) {
      result.hasStatus = status.some((field) => headers.includes(field));
      videos = headers.filter((key) => /video.*(url|link)|^videos?$/.test(key));
      disclosures = headers.filter((key) =>
        /incentiv|gifted|reward|disclosure|sponsored/.test(key),
      );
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
    if (disclosures.some((key) => record[key] && !/^(?:0|false|no|none)$/i.test(record[key]!)))
      mark("disclosure");
    if (variants.some((key) => record[key])) mark("variant");
    if (videos.some((key) => record[key])) mark("video");
    if (extras.some((key) => record[key])) mark("extra");
    const row = normalize(record);
    if (!row) {
      mark("skipped");
      continue;
    }
    const score = (source === "yotpo" && record.review_score) || record.rating;
    if (Number(score) !== row.rating) mark("rating");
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
      if (
        row.replyIsPublic &&
        (source === "judgeme" ||
          (source === "yotpo"
            ? !headers.includes("comment_public")
            : !headers.includes("replyispublic") && !headers.includes("reply_is_public")))
      )
        mark("reply");
    }
  }
  return result;
}
