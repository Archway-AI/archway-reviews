import { describe, expect, it } from "vitest";
import {
  parseCanonicalReviewInput,
  validateCanonicalMigrationRecord,
  type CanonicalReviewRecord,
} from "../../src/domain/canonical-migration.ts";
import {
  confirmPublicReply,
  normalizeJudgemeRecord,
  parseCsv,
  parseJudgemeCsv,
  parseOkendoCsv,
  parsePowerReviewsCsv,
  parseTrustpilotCsv,
  parseYotpoCsv,
} from "../../src/domain/import-key.ts";
import {
  parseJunipCsv,
  parseKlaviyoCsv,
  parseLooxCsv,
  parseReviewsIoCsv,
} from "../../src/domain/importers-expanded.ts";

const loox = (date: string) =>
  parseLooxCsv(
    `id,rating,review,date,productId,reply,reply_date\nl1,5,Great,"${date}",7,Thanks,"${date}"`,
  );
const reviewsIo = (date: string) =>
  parseReviewsIoCsv(`id,rating,review,date_created,product_id\nr1,5,Great,${date},7`);
const record = (extra: string) => {
  const [head, values] = extra ? extra.split("|") : ["", ""];
  const header = "id,product_id,rating,body,review_date,curated,reply" + (head ? "," + head : "");
  return parseCsv(`${header}\nj1,9,5,Warm,2026-03-01,ok,Thanks${values ? "," + values : ""}`)[0]!;
};
const confirmed = (extra: string) => {
  const r = record(extra);
  return confirmPublicReply(normalizeJudgemeRecord(r), r)?.replyIsPublic;
};
const review = (source_system: string, product_external_id = "shopify-7") => ({
  contract_version: "archway.migration.v1",
  entity_type: "review",
  source_system,
  external_id: "x1",
  source_updated_at: null,
  source_created_at: "2026-03-01T00:00:00.000000Z",
  is_deleted: false,
  product_external_id,
  product_name: null,
  reviewer_display_name: null,
  reviewer_email: null,
  rating: 5,
  title: null,
  body: "Warm",
  status: "published",
  sentiment: null,
  verified_buyer: null,
  tags_json: null,
  payload_json: null,
});

describe("Okendo day-1 fields", () => {
  it("keeps attributes, the verified claim, the name, the recommendation and videos", () => {
    const attributes = JSON.stringify([
      { title: "Skin Type", value: "Oily", type: "single-value" },
      { title: "Quality", value: 4, type: "range" },
      { title: "Uses", value: ["Morning", "Night"], type: "multi-value" },
    ]);
    const [row] = parseOkendoCsv(
      [
        "reviewId,productId,rating,body,status,dateCreated,reviewerName,isVerified,isRecommended,attribute_Fit,attributes,videoUrls",
        `r1,shopify-7,4,Nice,approved,2026-03-01,Ana,TRUE,true,True to size,"${attributes.replaceAll('"', '""')}","[""https://cdn.example.com/v.mp4""]"`,
      ].join("\n"),
    );
    expect(row).toMatchObject({
      productId: "7",
      authorName: "Ana",
      vendorVerifiedClaim: true,
      videoUrls: ["https://cdn.example.com/v.mp4"],
    });
    expect(row!.customAttributes).toEqual([
      { attributeKey: "fit", attributeLabel: "Fit", valueText: "True to size" },
      { attributeKey: "skin_type", attributeLabel: "Skin Type", valueText: "Oily" },
      { attributeKey: "quality", attributeLabel: "Quality", valueText: "4", numericScale: 4 },
      { attributeKey: "uses", attributeLabel: "Uses", valueText: '["Morning","Night"]' },
      { attributeKey: "recommended", attributeLabel: "Would recommend", valueText: "Yes" },
    ]);
  });

  it("leaves the fields out when the export has none", () => {
    const [row] = parseOkendoCsv(
      "reviewId,productId,rating,body,status,dateCreated,isRecommended,attribute_fit\nr1,7,4,Nice,approved,2026-03-01,maybe,",
    );
    expect(row).not.toHaveProperty("customAttributes");
    expect(row).not.toHaveProperty("videoUrls");
    expect(row!.vendorVerifiedClaim).toBe(false);
  });
});

describe("Yotpo day-1 fields", () => {
  it("keeps custom fields, the product title and the video", () => {
    const [row] = parseYotpoCsv(
      [
        "Review ID,Product ID,Product Title,Review Score,Review Content,Review Creation Date,Published,cf_Age Range,cf_Height,Published Video URL",
        "y1,9,Cosy Mug,5,Warm,2026-03-01,true,25-34,,https://cdn.example.com/y.mp4",
      ].join("\n"),
    );
    expect(row).toMatchObject({
      productName: "Cosy Mug",
      videoUrls: ["https://cdn.example.com/y.mp4"],
      customAttributes: [
        { attributeKey: "age_range", attributeLabel: "Age range", valueText: "25-34" },
      ],
    });
  });
});

describe("Judge.me day-1 fields", () => {
  it.each([
    ["verified-buyer", true],
    ["Verified Buyer", true],
    ["verified_purchase", true],
    ["buyer", true],
    ["email", false],
    ["unverified", false],
  ])("reads verified %s as a claim of %s", (verified, claim) => {
    const [row] = parseJudgemeCsv(
      `id,product_id,product_title,rating,body,review_date,curated,verified,video_url\nj1,9,Cosy Mug,5,Warm,2026-03-01,ok,${verified},https://cdn.example.com/j.mp4`,
    );
    expect(row).toMatchObject({
      vendorVerifiedClaim: claim,
      productName: "Cosy Mug",
      videoUrls: ["https://cdn.example.com/j.mp4"],
    });
  });
});

describe("secondary importer dates", () => {
  it.each([
    ["03/04/2026", "2026-03-04T00:00:00.000Z"],
    ["13/04/2026", "2026-04-13T00:00:00.000Z"],
    ["04/13/2026 3:05 PM", "2026-04-13T15:05:00.000Z"],
    ["Tue, 03 Nov 2026 10:00:00 +0100", "2026-11-03T09:00:00.000Z"],
    ["03 Nov 2026 10:00:00 EST", "2026-11-03T15:00:00.000Z"],
    ["2026-11-03T10:00:00Z", "2026-11-03T10:00:00.000Z"],
  ])("reads Loox %s as %s, month first when unsure", (date, utc) => {
    expect(loox(date)).toMatchObject([{ submittedAt: new Date(utc), replyDate: new Date(utc) }]);
  });

  it("reads REVIEWS.io day first when unsure", () => {
    expect(reviewsIo("03/04/2026")).toMatchObject([
      { submittedAt: new Date("2026-04-03T00:00:00.000Z") },
    ]);
    expect(reviewsIo("04/13/2026")).toMatchObject([
      { submittedAt: new Date("2026-04-13T00:00:00.000Z") },
    ]);
  });

  it.each(["31/31/2026", "02/30/2026", "31 Nov 2026", "Tue, 03 Foo 2026", "yesterday"])(
    "marks %s as a date it cannot read instead of using 1970",
    (date) => {
      const [row] = loox(date);
      expect(row).toMatchObject({ invalidDate: true, replyDate: null });
    },
  );

  it("keeps a missing date as no date, without a mark", () => {
    const [row] = loox("");
    expect(row).not.toHaveProperty("invalidDate");
    expect(row!.submittedAt.getTime()).toBe(0);
  });

  it("reads every secondary vendor's date", () => {
    const date = '"Tue, 03 Nov 2026 10:00:00 +0000"';
    const utc = new Date("2026-11-03T10:00:00.000Z");
    expect(parseJunipCsv(`id,rating,body,created_at,product_id\nj,5,Ok,${date},7`)).toMatchObject([
      { submittedAt: utc },
    ]);
    expect(
      parseKlaviyoCsv(`id,rating,content,created_at,product_id\nk,5,Ok,${date},7`),
    ).toMatchObject([{ submittedAt: utc }]);
    expect(
      parsePowerReviewsCsv(`review_id,page_id,rating,comments,created_date\np,7,5,Ok,${date}`),
    ).toMatchObject([{ submittedAt: utc }]);
    expect(parseTrustpilotCsv(`review_id,rating,body,created_at\nt,5,Ok,${date}`)).toMatchObject([
      { submittedAt: utc },
    ]);
  });
});

describe("secondary rating-only rows", () => {
  it("keeps a rating with an empty text column, an ID, a date and a product", () => {
    const rows = parseLooxCsv(
      [
        "id,rating,review,date,productId",
        "kept,4,,2026-11-05,7",
        ",4,,2026-11-05,7",
        "bad-date,4,,31/31/2026,7",
        "no-product,4,,2026-11-05,",
      ].join("\n"),
    );
    expect(rows).toEqual([
      expect.objectContaining({ sourceId: "kept", body: "", ratingOnly: true }),
    ]);
  });

  it("drops a row whose export has no text column", () => {
    expect(parseLooxCsv("id,rating,date,productId\nx,4,2026-11-05,7")).toEqual([]);
  });
});

describe("confirmed public replies", () => {
  it("makes a native reply public only when confirmed", () => {
    const r = record("");
    expect(normalizeJudgemeRecord(r)?.replyIsPublic).toBeUndefined();
    expect(confirmed("")).toBe(true);
  });

  it.each([
    ["reply_is_public|false", false],
    ["reply_email_only|true", false],
    ["comment_public|false", false],
    ["reply_email_only|false", true],
  ])("with %s the reply is public: %s", (extra, isPublic) => {
    expect(confirmed(extra)).toBe(isPublic);
  });
});

describe("canonical review sources", () => {
  it.each([
    ["okendo", "import_okendo", "7"],
    ["yotpo", "import_yotpo", "shopify-7"],
    ["judgeme", "import_judgeme", "shopify-7"],
    ["loox", "import_loox", "shopify-7"],
    ["junip", "import_junip", "shopify-7"],
    ["reviewsio", "import_reviewsio", "shopify-7"],
    ["powerreviews", "import_powerreviews", "shopify-7"],
  ])("imports %s reviews as %s", (system, reviewSource, productId) => {
    const valid = validateCanonicalMigrationRecord(review(system));
    expect(valid.ok).toBe(true);
    const parsed = parseCanonicalReviewInput((valid as { value: CanonicalReviewRecord }).value);
    expect(parsed).toMatchObject({
      ok: true,
      value: { reviewSource, importKey: `${system}:x1`, productId },
    });
  });

  it("refuses a review app it does not know", () => {
    expect(validateCanonicalMigrationRecord(review("trustpilot"))).toMatchObject({
      ok: false,
      error: { field: "source_system" },
    });
  });
});
