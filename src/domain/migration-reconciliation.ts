import { isSafeKey } from "./safe-key.ts";

type Scope = "product" | "group" | "store";
export interface RatingSnapshot {
  scope: Scope;
  id: string;
  stars: readonly number[];
}

function subjectKey(row: Pick<RatingSnapshot, "scope" | "id">, fields: number) {
  if (
    !row ||
    typeof row !== "object" ||
    Object.keys(row).length !== fields ||
    !["store", "product", "group"].includes(row.scope) ||
    typeof row.id !== "string" ||
    !isSafeKey(row.id)
  )
    throw new TypeError("Expected a known scope and a catalog ID");
  return row.scope + "/" + row.id;
}

function index(input: unknown, result = new Map<string, RatingSnapshot>()) {
  if (!Array.isArray(input) || input.length === 0)
    throw new TypeError("Expected nonempty rating snapshots");
  for (const row of input as RatingSnapshot[]) {
    const key = subjectKey(row, 3);
    if (
      !Array.isArray(row.stars) ||
      row.stars.length !== 5 ||
      row.stars.some((x) => !Number.isSafeInteger(x) || x < 0)
    )
      throw new TypeError("Expected scope, catalog ID and five nonnegative integer counts");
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
  return compare(index(reference), index(candidate));
}

function compare(before: Map<string, RatingSnapshot>, after: Map<string, RatingSnapshot>) {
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
  return {
    matched: differences.length === 0,
    subjects: before.size + after.size,
    differences: differences.toSorted((a, b) =>
      a.subject < b.subject ? -1 : a.subject > b.subject ? 1 : 0,
    ),
  };
}

function indexParts(parts: Iterable<unknown>) {
  const result = new Map<string, RatingSnapshot>();
  for (const part of parts) {
    index(part, result);
    if (result.size > 300_000) throw new RangeError("Too many subjects");
  }
  if (!result.size) throw new TypeError("Missing snapshot");
  return result;
}

/** Require a separate catalog so the same omission on both sides cannot pass. */
export function reconcileRatingParts(
  source: Iterable<unknown>,
  candidate: Iterable<unknown>,
  inventory: Iterable<unknown>,
) {
  const expected = new Set<string>();
  for (const part of inventory) {
    if (!Array.isArray(part) || !part.length || expected.size + part.length > 300_000)
      throw new TypeError("Invalid inventory");
    for (const row of part) {
      const key = subjectKey(row, 2);
      if (expected.has(key)) throw new TypeError("Duplicate inventory subject");
      expected.add(key);
    }
  }
  const subjects = expected.size;
  if (!subjects) throw new TypeError("Missing inventory");
  const before = indexParts(source),
    after = indexParts(candidate);
  const unexpected: string[] = [];
  for (const key of before.keys()) if (!expected.delete(key)) unexpected.push(key);
  for (const key of after.keys())
    if (!before.has(key) && !expected.delete(key)) unexpected.push(key);
  const result = compare(before, after);
  const missingFromBoth = [...expected].toSorted();
  return {
    ...result,
    matched: result.matched && !unexpected.length && !missingFromBoth.length,
    inventory: { subjects, missingFromBoth, unexpected: unexpected.toSorted() },
  };
}
