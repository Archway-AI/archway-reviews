import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { compareReviewExports } from "../../scripts/compare-review-exports.ts";
import { compareYotpoExports } from "../../scripts/compare-yotpo-exports.ts";

import { normalizeOkendoRecord, normalizeYotpoRecord } from "../../src/domain/csv-vendors.ts";

it("never treats a foreign permission column as consent or ignores a private veto", () => {
  const okendo = { rating: "4", body: "Example", reply: "Private" };
  const yotpo = { rating: "4", body: "Example", comment_content: "Private" };
  // A foreign alias grants nothing: the reply stays private unless a person confirms it.
  expect(normalizeOkendoRecord({ ...okendo, reply_public: "true" })?.replyIsPublic).toBeUndefined();
  expect(
    normalizeOkendoRecord({ ...okendo, replyispublic: "true", reply_public: "false" })
      ?.replyIsPublic,
  ).toBe(false);
  expect(
    normalizeYotpoRecord({ ...yotpo, comment_public: "true", reply_is_public: "false" })
      ?.replyIsPublic,
  ).toBe(false);
});

const cases = [
  { vendor: "judgeme", header: "id,product_id,rating,body,status,curated,reply,reply_is_public" },
  { vendor: "okendo", header: "reviewId,productId,rating,body,status,id,reply,replyIsPublic" },
] as const;

function describeFile(
  vendor: string,
  host: string,
  later: boolean,
  rows: number,
  chunks: Iterable<Buffer>,
) {
  const hash = createHash("sha256");
  for (const b of chunks) hash.update(b);
  return {
    vendor,
    host,
    account: "private-account",
    store: "private-store",
    rows,
    from: "2026-12-01T12:30:00Z",
    through: later ? "2026-12-04T13:00:00Z" : "2026-12-02T12:30:00Z",
    sha256: hash.digest("hex"),
  };
}

it("matches translated IDs without concealing a changed source schema in the ledger", async () => {
  const data = "\na,42,4,Fine,published";
  const native = [
    Buffer.from("Review ID,Product ID,Review Score,Review Content,Review Status" + data),
  ];
  const translated = [
    Buffer.from(
      "ID de la reseña,ID del producto,Puntuación de la reseña,Contenido de la reseña,Estado de la reseña" +
        data,
    ),
  ];
  const compare = (before: Buffer[]) =>
    compareReviewExports(
      describeFile("yotpo", "shopify", false, 1, before),
      before,
      describeFile("yotpo", "shopify", true, 1, translated),
      translated,
    );
  expect(await compare(native)).toMatchObject({ changed: 1, unchanged: 0, unresolvedRows: 0 });
  expect(await compare(translated)).toMatchObject({ changed: 0, unchanged: 1, unresolvedRows: 0 });
});

for (const { vendor, header } of cases) {
  const row = 'private-id,15,4,"one, two",published,,initial reply,false';
  const before = [
    row,
    "b,15,5,change me,published,,,",
    "c,15,3,gone,published,,,",
    "d,15,1,original,hidden,,,",
    "e,15,5,stays,published,,,",
  ];
  const after = [
    "e,15,5,stays,published,,,",
    "b,15,5,changed,hidden,,,",
    row.replace("initial", "private"),
    "d,15,,,removed,,,",
    "f,15,5,new,published,,,",
  ];
  function file(lines: string[], later: boolean, host = "shopify", columns: string = header) {
    const data = Buffer.from([columns, ...lines].join("\n"));
    const chunks = [data.subarray(0, 13), data.subarray(13)];
    return { info: describeFile(vendor, host, later, lines.length, chunks), chunks };
  }
  it.each(["shopify", "commerce"])(
    "accounts for " + vendor + " edits and holds on %s without disclosing customer content",
    async (host) => {
      const a = file(before, false, host);
      const b = file(after, true, host);
      const result = await compareReviewExports(a.info, a.chunks, b.info, b.chunks);
      expect(result).toMatchObject({
        coverageVerified: false,
        overlapHours: 24,
        changed: 3,
        unchanged: 1,
        onlyInBaseline: 1,
        onlyInFinal: 1,
        publishedToHeld: 1,
        heldToPublished: 0,
        deletionLabels: 1,
        unresolvedRows: 0,
        needsReview: true,
      });
      expect(result.examples).toContainEqual({ before: 1, after: 3, reason: "changed" });
      expect(JSON.stringify(result)).not.toMatch(/initial|private|reply|one, two|change me/);
      const reordered = file(before.toReversed(), true, host);
      expect(
        await compareReviewExports(a.info, a.chunks, reordered.info, reordered.chunks),
      ).toMatchObject({ unchanged: 5, needsReview: false });
    },
  );
  it("refuses mismatched " + vendor + " identity and vendor receipts", async () => {
    const a = file([row], false);
    const b = file([row], true);
    for (const invalid of ["yotpo", undefined, "", "other"]) {
      await expect(
        compareReviewExports(a.info, a.chunks, { ...b.info, vendor: invalid }, b.chunks),
      ).rejects.toThrow();
    }
    await expect(compareYotpoExports(a.info, a.chunks, b.info, b.chunks)).rejects.toThrow();
    for (const invalid of [
      file([row, row], true),
      file([row + ",another-id"], true, "shopify", header + ",review_id"),
      file([row.replace("private-id", "")], true),
      file([row.replace(",4,", ",4.2,")], true),
      file([row + ",true"], true, "shopify", header + ",isDeleted"),
    ]) {
      await expect(
        compareReviewExports(a.info, a.chunks, invalid.info, invalid.chunks),
      ).rejects.toThrow();
    }
    if (vendor === "okendo") {
      const bad = file([row.replace("published,,", "published,another-id,")], true);
      await expect(compareReviewExports(a.info, a.chunks, bad.info, bad.chunks)).rejects.toThrow();
    }
  });
  it(
    "flags unresolved " + vendor + " status and subject even on otherwise identical files",
    async () => {
      const conflict =
        vendor === "judgeme" ? row.replace("published,,", "published,hidden,") : row + ",99";
      const cols = vendor === "judgeme" ? header : header + ",product_id";
      const a = file([conflict], false, "shopify", cols);
      const b = file([conflict], true, "shopify", cols);
      expect(await compareReviewExports(a.info, a.chunks, b.info, b.chunks)).toMatchObject({
        unchanged: 1,
        unresolvedRows: 2,
        needsReview: true,
      });
    },
  );
  it(
    "flags conflicting and unrecognized " + vendor + " visibility fields with no changes",
    async () => {
      for (const [line, columns] of [
        [row + ",false", header + ",published"],
        [row.replace("published", "undecided"), header],
      ] as const) {
        const a = file([line], false, "commerce", columns),
          b = file([line], true, "commerce", columns);
        expect(await compareReviewExports(a.info, a.chunks, b.info, b.chunks)).toMatchObject({
          unchanged: 1,
          unresolvedRows: 2,
          needsReview: true,
        });
      }
    },
  );
  it(
    "compares streamed " + vendor + " exports while bounding examples",
    async () => {
      const profile = process.env.REVIEWS_OVERLAP_BENCH === "1";
      const rows = profile ? 100001 : 100;
      function* chunks(later: boolean) {
        yield Buffer.from(header + "\n");
        for (let i = 0; i < rows; i += 500) {
          const block = [];
          for (let j = i; j < Math.min(rows, i + 500); j++) {
            block.push(
              `review-${j},17,4,商品レビュー,${later && j % 2 === 0 ? "hidden" : "published"},,,\n`,
            );
          }
          yield Buffer.from(block.join(""));
        }
      }
      const a = describeFile(vendor, "commerce", false, rows, chunks(false));
      const b = describeFile(vendor, "commerce", true, rows, chunks(true));
      const cpu = process.cpuUsage(),
        start = performance.now();
      const result = await compareReviewExports(a, chunks(false), b, chunks(true), {
        ledger: true,
      });
      const ms = performance.now() - start,
        usage = process.cpuUsage(cpu);
      expect(result).toMatchObject({
        unchanged: Math.floor(rows / 2),
        changed: Math.ceil(rows / 2),
        publishedToHeld: Math.ceil(rows / 2),
        unresolvedRows: 0,
        needsReview: true,
      });
      expect(result.examples).toHaveLength(25);
      expect(result.ledger?.rows).toHaveLength(rows);
      expect(result.ledger?.rows.at(-1)).toMatchObject({ before: rows, after: rows });
      if (profile)
        console.info(
          JSON.stringify({
            overlapVendor: vendor,
            ledgerBytes: Buffer.byteLength(JSON.stringify(result.ledger)),
            rowsPerFile: rows,
            ms,
            rowsPerSecond: Math.round((2000 * rows) / ms),
            nodeCpuMs: (usage.user + usage.system) / 1000,
            peakKiB: process.resourceUsage().maxRSS,
          }),
        );
    },
    60000,
  );
}

it.each([
  ["judgeme", "id,rating,body,status,reply,reply_is_public,reply_public"],
  ["okendo", "reviewId,rating,body,status,reply,replyIsPublic,reply_is_public"],
  [
    "yotpo",
    "Review ID,Review Score,Review Content,Review Status,Comment Content,Comment Public,Comment Is Public",
  ],
])("requires consistent %s reply permissions across identical inputs", async (vendor, header) => {
  for (const [flags, unresolved] of [
    ["true,false", 2],
    ["false,true", 2],
    ["yes,", 2],
    ["private,false", 0],
    ["yes,public", 0],
    ["?,?", 2],
    [",", 2],
  ] as const) {
    const chunks = [Buffer.from(header + "\na,5,Good,published,Private reply," + flags + "\n")];
    const result = await compareReviewExports(
      describeFile(vendor, "shopify", false, 1, chunks),
      chunks,
      describeFile(vendor, "shopify", true, 1, chunks),
      chunks,
    );
    expect(result).toMatchObject({
      unchanged: 1,
      unresolvedRows: unresolved,
      needsReview: unresolved > 0,
    });
    expect(JSON.stringify(result)).not.toContain("Private reply");
  }
});
it("flags conflicting or invalid Yotpo scores without treating number formatting as a difference", async () => {
  for (const [alias, unresolved] of [
    ["1.0", 0],
    ["5", 2],
    ["1x", 2],
    ["1e0", 2],
    ["", 0],
  ] as const) {
    const chunks = [
      Buffer.from(
        "Review ID,Review Score,rating,Review Content,Review Status\na,1," +
          alias +
          ",Good,published\n",
      ),
    ];
    const result = await compareReviewExports(
      describeFile("yotpo", "commerce", false, 1, chunks),
      chunks,
      describeFile("yotpo", "commerce", true, 1, chunks),
      chunks,
    );
    expect(result).toMatchObject({
      unchanged: 1,
      unresolvedRows: unresolved,
      needsReview: unresolved > 0,
    });
  }
});

it("accounts for every position including a scoreless removal and an unobserved row without leaking the input", async () => {
  const header = "id,rating,body,status,reply,reply_public\n";
  const first = [
    Buffer.from(
      header +
        "secret,5,Private,published,,\n2,2,Original,published,,\n3,,,removed,retained,?\n4,4,Same,published,,\n",
    ),
  ];
  const last = [
    Buffer.from(
      header +
        "4,4,Same,published,,\n3,,,removed,retained,?\n2,2,Edit,hidden,,\n5,1,New,published,,\n",
    ),
  ];
  const a = describeFile("judgeme", "commerce", false, 4, first);
  const b = describeFile("judgeme", "commerce", true, 4, last);
  const small = await compareReviewExports(a, first, b, last);
  expect(small).toMatchObject({
    unresolvedRows: 2,
    deletionLabels: 1,
    changed: 1,
    needsReview: true,
  });
  expect(small).not.toHaveProperty("ledger");
  const report = await compareReviewExports(a, first, b, last, { ledger: true });
  expect(report).toEqual({
    ...small,
    ledger: {
      version: 1,
      vendor: "judgeme",
      baselineSha256: a.sha256,
      finalSha256: b.sha256,
      rows: [
        { before: 4, after: 1, reason: "unchanged" },
        {
          before: 3,
          after: 2,
          reason: "unchanged",
          beforeIssues: ["replyPermission", "deletionLabel"],
          afterIssues: ["replyPermission", "deletionLabel"],
        },
        { before: 2, after: 3, reason: "changed", visibility: "publishedToHeld" },
        { before: null, after: 4, reason: "onlyInFinal" },
        { before: 1, after: null, reason: "onlyInBaseline" },
      ],
    },
  });
  expect(JSON.stringify(report)).not.toMatch(/secret|private|retained|Original|Edit/);
  await expect(
    compareReviewExports(a, first, { ...b, sha256: a.sha256 }, last, { ledger: true }),
  ).rejects.toThrow("File did not match receipt");
});

it("retains conflicting Okendo product and variant aliases on a scoreless removal", async () => {
  const chunks = [
    Buffer.from(
      "reviewId,rating,body,status,productId,product_id,variantId,variant_id\nremoved-id,,,removed,shopify-17,18,20,21\n",
    ),
  ];
  const report = await compareReviewExports(
    describeFile("okendo", "commerce", false, 1, chunks),
    chunks,
    describeFile("okendo", "commerce", true, 1, chunks),
    chunks,
    { ledger: true },
  );
  expect(report).toMatchObject({
    deletionLabels: 1,
    unresolvedRows: 2,
    ledger: {
      rows: [
        {
          beforeIssues: ["product", "variant", "deletionLabel"],
          afterIssues: ["product", "variant", "deletionLabel"],
        },
      ],
    },
  });
});

it.each([
  [
    "judgeme",
    "id,rating,body,status,review_type,product_handle",
    "x,,,removed,store_review,cup",
    ["product", "deletionLabel"],
  ],
  [
    "okendo",
    "reviewId,rating,body,status,handle,productId",
    "x,,,removed,site_review,shopify-42",
    ["product", "deletionLabel"],
  ],
  [
    "yotpo",
    "Review ID,Review Score,Review Content,Review Status,Product ID,Product SKU",
    "x,,,removed,yotpo_site_reviews,CUP",
    ["product", "deletionLabel"],
  ],
  [
    "okendo",
    "reviewId,rating,body,status,handle,variantId",
    "x,,,removed,site_review,42",
    ["variant", "deletionLabel"],
  ],
  [
    "yotpo",
    "Review ID,Review Score,Review Content,Review Status,Product ID,Review Type,Variant ID",
    "x,,,removed,yotpo_site_reviews,product_review,42",
    ["product", "variant", "deletionLabel"],
  ],
] as const)(
  "flags product fields on explicit sparse %s store removals",
  async (vendor, header, row, issues) => {
    const chunks = [Buffer.from(header + "\n" + row + "\n")];
    const report = await compareReviewExports(
      describeFile(vendor, "shopify", false, 1, chunks),
      chunks,
      describeFile(vendor, "shopify", true, 1, chunks),
      chunks,
      { ledger: true },
    );
    expect(report).toMatchObject({
      unresolvedRows: 2,
      ledger: { rows: [{ beforeIssues: issues, afterIssues: issues }] },
    });
  },
);

function okendoReply(fields: Record<string, string>) {
  return normalizeOkendoRecord({ rating: "4", body: "Example", reply: "Private", ...fields });
}

it("treats an email-only marker as a restriction and never as consent", () => {
  expect(okendoReply({ reply_email_only: "true" })).toMatchObject({
    replyIsPublic: false,
    replyEmailOnly: "declared",
  });
  for (const marker of ["true", "yes", "1", "email only", "unknown", ""]) {
    expect(okendoReply({ replyispublic: "true", reply_email_only: marker })).toMatchObject({
      replyIsPublic: false,
      replyEmailOnly: "conflict",
    });
  }
  expect(okendoReply({ replyispublic: "email-only" })).toMatchObject({
    replyIsPublic: false,
    replyEmailOnly: "declared",
  });
  expect(okendoReply({ replyispublic: "no", reply_email_only: "TRUE" })).toMatchObject({
    replyIsPublic: false,
    replyEmailOnly: "declared",
  });
  expect(okendoReply({ replyispublic: "true", reply_email_only: "false" })?.replyIsPublic).toBe(
    true,
  );
  expect(okendoReply({ reply_email_only: "false" })?.replyIsPublic).toBeUndefined();
  expect(okendoReply({ replyispublic: "yes", comment_public: "email_only" })?.replyIsPublic).toBe(
    false,
  );
  expect(
    okendoReply({ replyispublic: "yes", reply_email_only: "false", comment_email_only: "yes" })
      ?.replyIsPublic,
  ).toBe(false);
});
