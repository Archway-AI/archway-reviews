import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { compareReviewExports } from "../../scripts/compare-review-exports.ts";
import { compareYotpoExports } from "../../scripts/compare-yotpo-exports.ts";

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
      const result = await compareReviewExports(a, chunks(false), b, chunks(true));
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
      if (profile)
        console.info(
          JSON.stringify({
            overlapVendor: vendor,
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
