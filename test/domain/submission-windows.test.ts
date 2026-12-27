import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { compareReviewExports, parseExportReceipt } from "../../scripts/compare-review-exports.ts";

const headers = {
  yotpo:
    "Review ID,Product ID,Review Score,Review Content,Review Status,Review Creation Date,Created At",
  judgeme: "id,product_id,rating,body,curated,review_date,date",
  okendo: "reviewId,productId,rating,body,status,dateCreated,date_created",
};
const vendors = ["judgeme", "okendo", "yotpo"] as const;
const cases = vendors.flatMap((vendor) =>
  ["shopify", "commerce"].map((host) => ({ vendor, host })),
);

function fixture(vendor: keyof typeof headers, host: string, times: string[], final: boolean) {
  const csv = Buffer.from(
    [
      headers[vendor],
      ...times.map((value) => {
        const [id, at, alias = ""] = value.split("|");
        return [id, 42, 4, "private review", "published", at, alias].join(",");
      }),
    ].join("\n"),
  );
  const receipt = {
    vendor,
    host,
    account: "private-account",
    store: "private-store",
    from: final ? "2026-03-29T00:00:00Z" : "2026-03-28T00:00:00Z",
    through: final ? "2026-03-31T00:00:00Z" : "2026-03-30T00:00:00Z",
    windowBasis: "submittedAt",
    sha256: createHash("sha256").update(csv).digest("hex"),
    rows: times.length,
  };
  return { receipt, chunks: [csv.subarray(0, 99), csv.subarray(99)] };
}

it.each(cases)(
  "pairs $vendor submissions across the exact UTC day on $host",
  async ({ vendor, host }) => {
    const first = "a|2026-03-28T20:00:00-04:00|2026-03-29T00:00:00Z";
    const last = "b||2026-03-30T05:29:59.999+05:30";
    const a = fixture(
      vendor,
      host,
      [
        "old|2026-03-28T23:59:59.999Z",
        first,
        last,
        "absent|2026-03-29T00:00:00Z",
        "move|2026-03-29T11:00:00Z",
      ],
      false,
    );
    const b = fixture(
      vendor,
      host,
      [
        last,
        first,
        "new|2026-03-30T00:00:00Z",
        "missing|2026-03-29T23:59:59.999Z",
        "move|2026-03-29T12:00:00Z",
      ],
      true,
    );
    const report = await compareReviewExports(a.receipt, a.chunks, b.receipt, b.chunks, {
      ledger: true,
    });
    expect(report).toMatchObject({
      coverageVerified: false,
      overlapHours: 24,
      needsReview: true,
      unresolvedRows: 0,
      unchanged: 2,
      changed: 1,
      onlyInBaseline: 2,
      onlyInFinal: 2,
      submissionOverlap: {
        paired: 2,
        changedTime: 1,
        missingFromBaseline: 1,
        missingFromFinal: 1,
        uncheckedRows: 0,
      },
    });
    expect(report.ledger?.rows.filter((row) => row.submissionIssue)).toEqual([
      { before: null, after: 4, reason: "onlyInFinal", submissionIssue: "missingFromBaseline" },
      { before: 5, after: 5, reason: "changed", submissionIssue: "changedTime" },
      { before: 4, after: null, reason: "onlyInBaseline", submissionIssue: "missingFromFinal" },
    ]);
    expect(JSON.stringify(report)).not.toMatch(/private|2026|absent/);
  },
);

it.each(cases)(
  "requires explicit, consistent $vendor instants within each $host window",
  async ({ vendor, host }) => {
    const rows = [
      "a|",
      "b|2026-02-29T12:00:00Z",
      "c|2026-03-29T12:00:00",
      "d|2026-03-29T00:00:00Z|2026-03-29T00:00:00.001Z",
      "e|2026-03-30T00:00:00Z",
      "f|2026-03-28T23:59:59.999Z",
      "g|2026-03-29T00:00:00Z|bad",
    ];
    const a = fixture(vendor, host, rows, false),
      b = fixture(vendor, host, rows, true);
    const report = await compareReviewExports(a.receipt, a.chunks, b.receipt, b.chunks, {
      ledger: true,
    });
    expect(report).toMatchObject({
      needsReview: true,
      unchanged: 7,
      unresolvedRows: 12,
      submissionOverlap: {
        paired: 0,
        changedTime: 0,
        missingFromBaseline: 0,
        missingFromFinal: 0,
        uncheckedRows: 12,
      },
    });
    expect(
      report.ledger?.rows.map(({ beforeIssues, afterIssues }) => [beforeIssues, afterIssues]),
    ).toEqual([
      [["missingSubmission"], ["missingSubmission"]],
      [["invalidSubmission"], ["invalidSubmission"]],
      [["invalidSubmission"], ["invalidSubmission"]],
      [["conflictingSubmission"], ["conflictingSubmission"]],
      [["outsideWindow"], undefined],
      [undefined, ["outsideWindow"]],
      [["invalidSubmission"], ["invalidSubmission"]],
    ]);
  },
);

it("binds the window basis to both receipts and retains old comparison semantics", async () => {
  const a = fixture("judgeme", "shopify", ["a|"], false),
    b = fixture("judgeme", "shopify", ["a|"], true);
  const { windowBasis, ...oldA } = a.receipt;
  const oldB = { ...oldA, through: b.receipt.through };
  expect(parseExportReceipt(Buffer.from(JSON.stringify(a.receipt)))).toEqual(a.receipt);
  const ordinary = await compareReviewExports(oldA, a.chunks, oldB, b.chunks);
  expect(ordinary.needsReview).toBe(false);
  expect(ordinary).not.toHaveProperty("submissionOverlap");
  await expect(compareReviewExports(oldA, a.chunks, b.receipt, b.chunks)).rejects.toThrow();
  const legacyA = fixture("yotpo", "shopify", ["a|"], false),
    legacyB = fixture("yotpo", "shopify", ["a|"], true);
  await expect(
    compareReviewExports(legacyA.receipt, legacyA.chunks, legacyB.receipt, legacyB.chunks, {
      legacyYotpo: true,
    }),
  ).rejects.toThrow();
  for (const basis of [null, "modified", 1, false]) {
    await expect(
      compareReviewExports(
        { ...a.receipt, windowBasis: basis },
        a.chunks,
        { ...b.receipt, windowBasis: basis },
        b.chunks,
      ),
    ).rejects.toThrow();
  }
  expect(() =>
    parseExportReceipt(Buffer.from(JSON.stringify({ ...a.receipt, unrelated: true }))),
  ).toThrow();
  expect(() =>
    parseExportReceipt(
      Buffer.from('{"windowBasis":"' + windowBasis + '",' + JSON.stringify(a.receipt).slice(1)),
    ),
  ).toThrow();
});
