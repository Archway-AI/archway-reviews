/** Existing receipts predate the explicit vendor field. They are valid only for Yotpo. */
import { compareReviewExports, runComparison, type Bytes } from "./compare-review-exports.ts";

export function compareYotpoExports(
  firstReceipt: unknown,
  first: Bytes,
  lastReceipt: unknown,
  last: Bytes,
) {
  return compareReviewExports(firstReceipt, first, lastReceipt, last, { legacyYotpo: true });
}
if (import.meta.main) await runComparison(true);
