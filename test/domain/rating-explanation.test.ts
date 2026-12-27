import { spawnSync } from "node:child_process";
import { afterAll, expect, it } from "vitest";
import { ratingFiles } from "../support/rating-files.ts";

const { pinnedFile, compare } = ratingFiles(afterAll);
const hosts = ["shopify", "commerce"];
const combinations = hosts.flatMap((host) =>
  ["yotpo", "judgeme", "okendo"].map((vendor) => ({ host, vendor })),
);

it.skipIf(process.env.REVIEWS_TEST_NATIVE_RATINGS !== "1").each(combinations)(
  "explains a $vendor group distribution on $host without exposing other subjects",
  ({ host, vendor }) => {
    const product = { scope: "product", id: "other-subject", stars: [3, 0, 1, 0, 0] };
    const group = { scope: "group", id: "g/42", stars: [1, 0, 0, 0, 1] };
    const before = pinnedFile("before", [product, group]);
    const inventory = pinnedFile("subjects", [
      { scope: "group", id: group.id },
      { scope: "product", id: product.id },
    ]);
    for (const changed of [false, true]) {
      const stars = changed ? [0, 1, 0, 1, 0] : group.stars;
      const after = pinnedFile("after", [{ ...group, stars }, product]);
      const receipt = pinnedFile("approval", {
        schema: "archway.reviews.rating-files.v1",
        vendor,
        host,
        account: "private-account",
        store: "fixture.example",
        tenantId: "019b65a7-a1d9-74a1-b33d-aa81f04e4200",
        lifecycleGeneration: "4",
        cutoffUnixMs: 1798300000000,
        inventory: inventory.sha256,
        source: [before.sha256],
        candidate: [after.sha256],
      });
      const args = [
        before.path,
        after.path,
        "--inventory",
        inventory.path,
        "--receipt",
        receipt.path,
        receipt.sha256,
      ];
      const byStar = changed ? [-1, 1, 0, 1, -1] : [0, 0, 0, 0, 0];
      expect(compare(args, changed ? 1 : 0)).toMatchObject({
        matched: !changed,
        differences: changed ? [{ subject: "group/g/42", reason: "rating_delta", byStar }] : [],
      });
      const result = spawnSync(
        "tools/reviews-ratings/target/release/reviews-ratings",
        [...args, "--explain", "group/g/42"],
        { encoding: "utf8", timeout: 10000 },
      );
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(changed ? 1 : 0);
      expect(result.stderr).toBe("");
      expect(JSON.parse(result.stdout)).toEqual({
        schema: "archway.reviews.rating-explanation.v1",
        matched: !changed,
        receiptSha256: receipt.sha256,
        subject: "group/g/42",
        inventory: { page: 1, row: 1 },
        source: { page: 1, row: 2, stars: group.stars, reviews: "2", weightedSum: "6" },
        candidate: { page: 1, row: 1, stars, reviews: "2", weightedSum: "6" },
        reason: changed ? "rating_delta" : "equal",
        byStar,
      });
    }
  },
);
