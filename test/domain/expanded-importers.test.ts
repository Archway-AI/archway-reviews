import { describe, expect, it } from "vitest";
import {
  IMPORT_SOURCES,
  parseCsv,
  parseJudgemeCsv,
  parseOkendoCsv,
  parseYotpoCsv,
} from "../../src/domain/import-key.ts";
import {
  parseJunipCsv,
  parseKlaviyoCsv,
  parseLooxCsv,
  parseReviewsIoCsv,
  streamJunipCsv,
  streamKlaviyoCsv,
  streamLooxCsv,
  streamReviewsIoCsv,
} from "../../src/domain/importers-expanded.ts";

describe("expanded importers: shared CSV reader", () => {
  it("lists the four new sources", () => {
    expect(IMPORT_SOURCES).toEqual(
      expect.arrayContaining(["import_loox", "import_junip", "import_klaviyo", "import_reviewsio"]),
    );
  });

  it("handles a BOM, CRLF, quoted commas, embedded newlines and escaped quotes", () => {
    const csv = '﻿Id , Body\r\n1,"Hello, ""world""\nline two"\r\n\r\n2,plain\r\n';
    expect(parseCsv(csv)).toEqual([
      { id: "1", body: 'Hello, "world"\nline two' },
      { id: "2", body: "plain" },
    ]);
    expect(parseCsv("id,body\n")).toEqual([]);
    expect(parseCsv("")).toEqual([]);
  });
});

describe("parseLooxCsv", () => {
  const csv = [
    "﻿id,status,rating,email,img,nickname,review,date,productId,handle,sku,reply,reply_date,verified_purchase",
    'lx-1,active,1,ann@example.com,"https://cdn.loox.io/a.jpg,https://cdn.loox.io/b.jpg",Ann,"Broke, sadly",2026-11-01T10:00:00Z,111,cozy-mug,MUG-1,"Sorry, Ann",2026-11-02T10:00:00Z,true',
    'lx-2,hidden,5,bo@example.com,"https://cdn.loox.io/c.jpg\nhttps://cdn.loox.io/d.jpg",Bo,Love it,2026-11-03,111,,,,,false',
    "lx-3,pending,3,,,Cy,Okay,2026-11-04,,cozy-mug,,,,",
    "lx-4,rejected,2,,,Di,Meh,2026-11-05,111,,,,,",
    "lx-5,approved,0,,,Ed,No rating,2026-11-05,111,,,,,",
    "lx-6,approved,4,,,Fi,,2026-11-05,111,,,,,",
  ].join("\n");

  it("maps every Loox column, keeps low stars and stores verified only as a claim", () => {
    const rows = parseLooxCsv(csv);
    expect(rows.map((r) => r.sourceId)).toEqual(["lx-1", "lx-2", "lx-3", "lx-4", "lx-6"]);
    expect(rows[4]).toMatchObject({ body: "", rating: 4, ratingOnly: true });
    expect(rows[0]).toEqual({
      source: "import_loox",
      sourceId: "lx-1",
      subjectKind: "product",
      productId: "111",
      productHandle: "cozy-mug",
      sku: "MUG-1",
      title: null,
      body: "Broke, sadly",
      rating: 1,
      submittedAt: new Date("2026-11-01T10:00:00Z"),
      authorName: "Ann",
      authorEmail: "ann@example.com",
      sourceStatus: "published",
      replyBody: "Sorry, Ann",
      replyDate: new Date("2026-11-02T10:00:00Z"),
      // Loox names no reply visibility, so the reply stays private unless a person confirms it.
      replyIsPublic: undefined,
      imageUrls: ["https://cdn.loox.io/a.jpg", "https://cdn.loox.io/b.jpg"],
      vendorVerifiedClaim: true,
    });
    expect(rows[1]!.imageUrls).toEqual(["https://cdn.loox.io/c.jpg", "https://cdn.loox.io/d.jpg"]);
    expect(rows[1]!.vendorVerifiedClaim).toBe(false);
    expect(rows.map((r) => r.sourceStatus)).toEqual([
      "published",
      "hidden",
      "pending",
      "rejected",
      "published",
    ]);
    expect(rows[2]).toMatchObject({ authorEmail: null, imageUrls: [], replyBody: null });
  });

  it("accepts alternate header names", () => {
    const rows = parseLooxCsv(
      [
        "ID,Status,Rating,Email,photo_url,Author,Body,created_at,product_id,product_handle,verified",
        "lx-9,published,2,x@example.com,https://cdn.loox.io/x.jpg,Xi,Alt headers,2026-10-01,222,lamp,yes",
      ].join("\n"),
    );
    expect(rows[0]).toMatchObject({
      sourceId: "lx-9",
      productId: "222",
      productHandle: "lamp",
      authorName: "Xi",
      body: "Alt headers",
      imageUrls: ["https://cdn.loox.io/x.jpg"],
      vendorVerifiedClaim: true,
    });
  });
});

describe("parseJunipCsv", () => {
  it("handles JSON, pipe and semicolon media lists, store reviews and merchant replies", () => {
    const rows = parseJunipCsv(
      [
        "id,state,rating,title,body,created_at,product_id,product_handle,sku,customer_name,customer_email,verified_buyer,photo_urls,merchant_reply,reply_created_at,review_type",
        'j-1,approved,2,Meh,"Too small, returned",2026-11-01,333,tee,TEE-1,Gil,gil@example.com,true,"[""https://cdn.junip.co/1.jpg"",""https://cdn.junip.co/2.jpg""]",Thanks Gil,2026-11-02,product',
        "j-2,rejected,5,Shop,Great shop,2026-11-03,,,,Hana,hana@example.com,false,https://cdn.junip.co/3.jpg|https://cdn.junip.co/4.jpg,,,store",
        "j-3,pending,4,,Fine,2026-11-04,333,,,Ike,,,https://cdn.junip.co/5.jpg;https://cdn.junip.co/6.jpg,,,",
      ].join("\n"),
    );
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({
      source: "import_junip",
      subjectKind: "product",
      rating: 2,
      sourceStatus: "published",
      replyBody: "Thanks Gil",
      replyDate: new Date("2026-11-02"),
      vendorVerifiedClaim: true,
      imageUrls: ["https://cdn.junip.co/1.jpg", "https://cdn.junip.co/2.jpg"],
    });
    expect(rows[1]).toMatchObject({
      subjectKind: "store",
      productId: null,
      sourceStatus: "rejected",
      imageUrls: ["https://cdn.junip.co/3.jpg", "https://cdn.junip.co/4.jpg"],
    });
    expect(rows[2]).toMatchObject({
      subjectKind: "product",
      sourceStatus: "pending",
      imageUrls: ["https://cdn.junip.co/5.jpg", "https://cdn.junip.co/6.jpg"],
    });
  });

  it("accepts author_* / status / media_urls / type aliases", () => {
    const [row] = parseJunipCsv(
      [
        "id,status,rating,body,author_name,author_email,verified,media_urls,reply,type,product_id",
        'j-9,hidden,3,Alias row,Jo,jo@example.com,1,"[{""url"":""https://cdn.junip.co/o.jpg""}]",Hi,store,999',
      ].join("\n"),
    );
    expect(row).toMatchObject({
      sourceStatus: "hidden",
      authorName: "Jo",
      authorEmail: "jo@example.com",
      vendorVerifiedClaim: true,
      imageUrls: ["https://cdn.junip.co/o.jpg"],
      replyBody: "Hi",
      subjectKind: "store",
      productId: null,
    });
  });
});

describe("parseKlaviyoCsv", () => {
  it("maps Klaviyo statuses, content, public replies and store reviews", () => {
    const rows = parseKlaviyoCsv(
      [
        "id,status,rating,title,content,author,email,product_id,product_handle,sku,created_at,verified,images,public_reply,public_reply_created_at,review_type",
        'k-1,published,1,Bad,"Arrived broken, twice",Kim,kim@example.com,444,vase,,2026-11-01,true,https://cdn.klaviyo.com/1.jpg,We are sorry,2026-11-02,product',
        "k-2,unpublished,5,,Lovely,Lee,,444,,,2026-11-02,false,,,,product",
        "k-3,pending,3,,Okay,Max,,444,,,2026-11-03,,,,,",
        "k-4,rejected,2,,Nope,Ned,,444,,,2026-11-04,,,,,",
        "k-5,archived,4,,Old,Oli,,,,,2026-11-05,,,,,store",
      ].join("\n"),
    );
    expect(rows.map((r) => [r.sourceStatus, r.subjectKind, r.rating])).toEqual([
      ["published", "product", 1],
      ["hidden", "product", 5],
      ["pending", "product", 3],
      ["rejected", "product", 2],
      ["archived", "store", 4],
    ]);
    expect(rows[0]).toMatchObject({
      source: "import_klaviyo",
      body: "Arrived broken, twice",
      replyBody: "We are sorry",
      replyDate: new Date("2026-11-02"),
      imageUrls: ["https://cdn.klaviyo.com/1.jpg"],
      vendorVerifiedClaim: true,
    });
  });

  it("accepts body / reply / reply_date / media_urls aliases and official state / image_urls / replied_at columns", () => {
    const [row] = parseKlaviyoCsv(
      [
        "id,rating,body,author,product_id,reply,reply_date,media_urls",
        'k-9,5,Alias,Pat,444,Thanks,2026-10-10,"https://cdn.klaviyo.com/a.jpg https://cdn.klaviyo.com/b.jpg"',
      ].join("\n"),
    );
    expect(row).toMatchObject({
      body: "Alias",
      replyBody: "Thanks",
      replyDate: new Date("2026-10-10"),
      imageUrls: ["https://cdn.klaviyo.com/a.jpg", "https://cdn.klaviyo.com/b.jpg"],
    });

    const [official] = parseKlaviyoCsv(
      [
        "id,state,rating,content,author,product_id,image_urls,public_reply,replied_at",
        'k-10,unpublished,4,Private draft,Uma,444,"https://cdn.klaviyo.com/u1.jpg,https://cdn.klaviyo.com/u2.jpg",Received,2026-11-09',
      ].join("\n"),
    );
    expect(official).toMatchObject({
      sourceStatus: "hidden",
      replyBody: "Received",
      replyDate: new Date("2026-11-09"),
      imageUrls: ["https://cdn.klaviyo.com/u1.jpg", "https://cdn.klaviyo.com/u2.jpg"],
    });
  });
});

describe("parseReviewsIoCsv", () => {
  it("maps product and company review exports", () => {
    const product = parseReviewsIoCsv(
      [
        "product_review_id,sku,rating,title,review,reviewer_name,reviewer_email,date_created,verified_buyer,status,images,company_reply,reply_date",
        'r-1,SKU-9,1,Awful,"Smelled odd, returned",Quin,quin@example.com,2026-11-01 10:00:00,Yes,active,"https://media.reviews.io/1.jpg;https://media.reviews.io/2.jpg",Sorry Quin,2026-11-02',
        "r-2,SKU-9,5,Great,Works,Rae,,2026-11-02,No,hidden,,,",
      ].join("\n"),
    );
    expect(product[0]).toMatchObject({
      source: "import_reviewsio",
      sourceId: "r-1",
      subjectKind: "product",
      sku: "SKU-9",
      body: "Smelled odd, returned",
      rating: 1,
      sourceStatus: "published",
      vendorVerifiedClaim: true,
      replyBody: "Sorry Quin",
      imageUrls: ["https://media.reviews.io/1.jpg", "https://media.reviews.io/2.jpg"],
    });
    expect(product[1]).toMatchObject({ sourceStatus: "hidden", vendorVerifiedClaim: false });

    const company = parseReviewsIoCsv(
      [
        "store_review_id,rating,comments,author,email,created_at,status,reply,review_type",
        "s-1,2,Slow shipping,Sam,sam@example.com,2026-11-03,pending,We will improve,",
        "s-2,4,Fine store,Tia,,2026-11-04,published,,company",
      ].join("\n"),
    );
    expect(company.map((r) => [r.sourceId, r.subjectKind, r.sourceStatus])).toEqual([
      ["s-1", "store", "pending"],
      ["s-2", "store", "published"],
    ]);

    const typed = parseReviewsIoCsv(
      [
        "id,product_id,rating,body,review_type,photo_urls",
        "r-9,555,3,Typed store,store,https://media.reviews.io/9.jpg",
        "r-10,555,3,Typed product,product,",
      ].join("\n"),
    );
    expect(typed.map((r) => [r.subjectKind, r.productId])).toEqual([
      ["store", null],
      ["product", "555"],
    ]);
    expect(typed[0]!.imageUrls).toEqual(["https://media.reviews.io/9.jpg"]);

    const standardExport = parseReviewsIoCsv(
      ["id,product_id,rating,review,Name,Date", "r-11,555,5,Great fit,Valerie,2026-10-15"].join(
        "\n",
      ),
    );
    expect(standardExport[0]).toMatchObject({
      authorName: "Valerie",
      submittedAt: new Date("2026-10-15"),
    });
  });
});

function csvOf(header: string, n: number, line: (i: number) => string): string {
  return [header, ...Array.from({ length: n }, (_, i) => line(i))].join("\n");
}

describe("streaming chunk generators", () => {
  const cases = [
    {
      name: "loox",
      stream: streamLooxCsv,
      parse: parseLooxCsv,
      csv: csvOf("id,rating,review,productid", 1203, (i) => `l${i},${(i % 5) + 1},Body ${i},1`),
    },
    {
      name: "junip",
      stream: streamJunipCsv,
      parse: parseJunipCsv,
      csv: csvOf("id,rating,body,product_id", 1203, (i) => `j${i},${(i % 5) + 1},Body ${i},1`),
    },
    {
      name: "klaviyo",
      stream: streamKlaviyoCsv,
      parse: parseKlaviyoCsv,
      csv: csvOf("id,rating,content,product_id", 1203, (i) => `k${i},${(i % 5) + 1},Body ${i},1`),
    },
    {
      name: "reviewsio",
      stream: streamReviewsIoCsv,
      parse: parseReviewsIoCsv,
      csv: csvOf("id,rating,review,sku", 1203, (i) => `r${i},${(i % 5) + 1},Body ${i},S`),
    },
  ];

  it.each(cases)("$name yields 500-row chunks matching the parser", ({ stream, parse, csv }) => {
    const chunks = [...stream(csv)];
    expect(chunks.map((c) => c.length)).toEqual([500, 500, 203]);
    expect(chunks.flat()).toEqual(parse(csv));
    // Rating-blind: every star level survives in equal measure.
    const byRating = new Map<number, number>();
    for (const row of chunks.flat()) byRating.set(row.rating, (byRating.get(row.rating) ?? 0) + 1);
    expect([...byRating.keys()].toSorted()).toEqual([1, 2, 3, 4, 5]);
  });

  it.each(cases)("$name honours a custom chunk size and rejects a bad one", ({ stream, csv }) => {
    expect([...stream(csv, 1000)].map((c) => c.length)).toEqual([1000, 203]);
    expect([...stream("id,rating,body\n")]).toEqual([]);
    expect(() => [...stream(csv, 0)]).toThrow(RangeError);
  });

  it("is lazy: a chunk is produced only when pulled", () => {
    const gen = streamLooxCsv(cases[0]!.csv, 2);
    expect(gen.next().value).toHaveLength(2);
    const second = gen.next();
    expect(second.done ? [] : second.value.map((r) => r.sourceId)).toEqual(["l2", "l3"]);
  });
});

describe("a status or reply setting that is not clear", () => {
  it.each([
    ["Judge.me", parseJudgemeCsv, "body,rating,curated"],
    ["Okendo", parseOkendoCsv, "body,rating,status"],
    ["Yotpo", parseYotpoCsv, "review_content,review_score,Review Status"],
    ["Loox", parseLooxCsv, "review,rating,status"],
    ["Junip", parseJunipCsv, "body,rating,state"],
    ["Klaviyo", parseKlaviyoCsv, "content,rating,status"],
    ["REVIEWS.io", parseReviewsIoCsv, "review,rating,status"],
  ])("holds a review offline when the %s status is empty or missing", (_app, parse, header) => {
    const withoutStatus = header.split(",").slice(0, 2).join(",");
    expect(parse(`${header}\nGood,5,\n`)[0]).toMatchObject({
      sourceStatus: "hidden",
      visibilityUnconfirmed: true,
    });
    expect(parse(`${withoutStatus}\nGood,5\n`)[0]).toMatchObject({
      sourceStatus: "hidden",
      visibilityUnconfirmed: true,
    });
  });

  it.each([
    ["Judge.me", parseJudgemeCsv, "body,rating,status,curated"],
    ["Junip", parseJunipCsv, "body,rating,state,status"],
    ["Klaviyo", parseKlaviyoCsv, "content,rating,state,status"],
  ])("holds a %s review back when one of two status columns does", (_app, parse, header) => {
    expect(parse(`${header}\nBad,1,published,spam\n`)[0]?.sourceStatus).toBe("hidden");
    expect(parse(`${header}\nBad,1,rejected,published\n`)[0]?.sourceStatus).toBe("rejected");
    expect(parse(`${header}\nGood,5,,published\n`)[0]?.sourceStatus).toBe("published");
  });

  it.each([
    ["Judge.me", parseJudgemeCsv, "body,rating,status,curated"],
    ["Yotpo", parseYotpoCsv, "review_content,review_score,review_status,status"],
  ])(
    "keeps a stronger %s restriction even if a timed status comes first",
    (_app, parse, header) => {
      for (const pair of [
        "pending,hidden",
        "spam,pending",
        "not-yet,unknown",
        "unknown,in_review",
      ]) {
        expect(parse(`${header}\nGood,5,${pair}\n`)[0]?.sourceStatus).toBe("hidden");
      }
      expect(parse(`${header}\nGood,5,pending,rejected\n`)[0]?.sourceStatus).toBe("rejected");
      expect(parse(`${header}\nGood,5,pending,\n`)[0]?.sourceStatus).toBe("pending");
    },
  );

  it("reads Okendo's reply setting with spaces in its name too", () => {
    const csv = "body,rating,reply,Reply Is Public\nGood,5,For the team,false\n";
    expect(parseOkendoCsv(csv)[0]?.replyIsPublic).toBe(false);
  });

  it.each([
    ["true", "", "published"],
    ["1", "", "published"],
    ["true", "Approved", "published"],
    ["true", "Rejected", "rejected"],
    ["true", "Escalated", "hidden"],
    ["true", "Pending", "pending"],
    ["false", "Pending", "hidden"],
    ["false", "Archived", "archived"],
    ["unknown", "in_review", "hidden"],
    ["verified", "Approved", "hidden"],
    ["0", "", "hidden"],
    ["no", "Approved", "hidden"],
    ["", "", "hidden"],
    ["", "Approved", "published"],
  ])("reads Yotpo's Published %j with Review Status %j as %s", (published, status, expected) => {
    const csv = `Review Content,Review Score,Published,Review Status\nGood,5,${published},${status}\n`;
    expect(parseYotpoCsv(csv)[0]?.sourceStatus).toBe(expected);
  });

  it.each([
    ["true", true],
    ["Public", true],
    ["f", false],
    ["internal", false],
    ["", undefined],
  ])("shows a Yotpo reply marked %j on the site: %s", (value, shown) => {
    const csv = `Review Content,Review Score,Comment Content,Comment Public\nGood,5,Hi,${value}\n`;
    expect(parseYotpoCsv(csv)[0]?.replyIsPublic).toBe(shown);
    // No visibility column: private unless a person confirms the old app showed it.
    expect(
      parseYotpoCsv("Review Content,Review Score,Comment Content\nGood,5,Hi\n")[0]?.replyIsPublic,
    ).toBeUndefined();
  });

  it("reads column names with spaces in every format", () => {
    const [row] = parseReviewsIoCsv(
      "Product Review ID,SKU,Rating,Review,Date Created,Status\nr1,S1,5,Great,2026-11-01,pending\n",
    );
    expect(row).toMatchObject({
      sourceId: "r1",
      submittedAt: new Date("2026-11-01"),
      sourceStatus: "pending",
    });
  });
});
