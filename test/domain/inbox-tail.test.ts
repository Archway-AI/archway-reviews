import { describe, expect, it } from "vitest";
import { compareInbox } from "../../scripts/inbox-tail.ts";

const pairs = Array.from({ length: 125 }, (_, i) => i);
const old = pairs.map((pair) => [pair, 30, 2, 4, 6, 2, 2, 2, 2]);
const next = pairs.map((pair) => [
  pair,
  pair === 5 ? 100 : pair === 3 ? 90 : 20,
  1,
  pair === 3 ? 77 : 9,
  4,
  1,
]);
const rows = (side: string, rawMs: number[][]) =>
  JSON.stringify({ tenant: 0, limit: 25, concurrent: true, side, rawMs });
const baseline = rows("baseline", old);

describe("paired inbox latency reports", () => {
  it("keeps the actual p99 request and its matched partner, independent of input order", () => {
    const report = compareInbox(["Vitest run", rows("candidate", next.toReversed()), baseline]);
    expect(report).toMatchObject([
      {
        n: 125,
        faster: 123,
        pairedMedianMs: -10,
        first: -10,
        second: -10,
        candidate: {
          p50: 20,
          p95: 20,
          p99: 90,
          max: 100,
          tail: { pair: 3, count: 77, details: 4, entry: 1, otherSql: 1, remaining: 7 },
        },
        pairedBaselineMs: 30,
      },
    ]);
  });
  it("rejects skipped pairs, duplicate reports and impossible durations", () => {
    for (const input of [
      [],
      [baseline],
      [baseline, baseline],
      [baseline, rows("candidate", next.slice(1))],
      [baseline, rows("candidate", [next[1]!, ...next.slice(1)])],
      [baseline, rows("candidate", [[0, 5, 2, 2, 2, 2], ...next.slice(1)])],
      [baseline, rows("candidate", [[0, 15, 2, 2, -1, 2], ...next.slice(1)])],
    ])
      expect(() => compareInbox(input)).toThrow();
  });
});
