import { isSafeKey } from "./safe-key.ts";

type Scope = "product" | "group" | "store";
export interface RatingSnapshot {
  scope: Scope;
  id: string;
  stars: readonly number[];
}
function index(input: unknown) {
  if (!Array.isArray(input) || input.length === 0)
    throw new TypeError("Expected nonempty rating snapshots");
  const result = new Map<string, RatingSnapshot>();
  for (const row of input as RatingSnapshot[]) {
    if (
      !row ||
      typeof row !== "object" ||
      Object.keys(row).length !== 3 ||
      !["store", "product", "group"].includes(row.scope) ||
      typeof row.id !== "string" ||
      !isSafeKey(row.id) ||
      !Array.isArray(row.stars) ||
      row.stars.length !== 5 ||
      row.stars.some((x) => !Number.isSafeInteger(x) || x < 0)
    )
      throw new TypeError("Expected scope, catalog ID and five nonnegative integer counts");
    const key = row.scope + "/" + row.id;
    if (result.has(key)) throw new TypeError("Duplicate subject in snapshot");
    result.set(key, row);
  }
  return result;
}

/** Browser clients must reject malformed or partial rating reports. */
export function isRatingSnapshotList(value: unknown): value is RatingSnapshot[] {
  if (!Array.isArray(value) || value.length > 10000) return false;
  if (!value.length) return true;
  try {
    index(value);
    return true;
  } catch {
    return false;
  }
}

/** Never cancel differences across products, across groups or across ratings. */
export function reconcileRatings(reference: unknown, candidate: unknown) {
  const before = index(reference),
    after = index(candidate);
  const differences: { subject: string; reason: string; byStar: number[] | null }[] = [];
  for (const [subject, left] of before) {
    const right = after.get(subject);
    if (!right) {
      differences.push({ subject, reason: "missing_in_candidate", byStar: null });
      continue;
    }
    after.delete(subject);
    if (right.stars.every((count, i) => count === left.stars[i])) continue;
    const byStar = right.stars.map((count, i) => count - left.stars[i]!);
    differences.push({ subject, reason: "rating_delta", byStar });
  }
  for (const subject of after.keys()) {
    differences.push({ subject, reason: "only_in_candidate", byStar: null });
  }
  differences.sort((a, b) => (a.subject < b.subject ? -1 : a.subject > b.subject ? 1 : 0));
  return { matched: differences.length === 0, subjects: before.size + after.size, differences };
}
