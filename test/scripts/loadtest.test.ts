import { describe, expect, it } from "vitest";
import { summarizePlan } from "../../scripts/loadtest/explain.ts";
import {
  Checks,
  mulberry32,
  parseCliOptions,
  summarizeLatency,
  UsageError,
} from "../../scripts/loadtest/support.ts";

const URL = "postgres://postgres@127.0.0.1:5432/postgres";

describe("loadtest CLI options", () => {
  it("defaults to full mode and all four suites in order", () => {
    expect(parseCliOptions([`--database-url=${URL}`], {})).toEqual({
      mode: "full",
      databaseUrl: URL,
      jsonOut: null,
      suites: ["soak", "isolation", "blackbox", "production"],
      soakSeconds: null,
    });
  });

  it("reads quick mode, a JSON path, a suite subset and a soak override", () => {
    expect(
      parseCliOptions(
        ["--mode=quick", "--json-out=out.json", "--suites=4,soak", "--soak-seconds=30"],
        { LOADTEST_DATABASE_URL: URL },
      ),
    ).toEqual({
      mode: "quick",
      databaseUrl: URL,
      jsonOut: "out.json",
      suites: ["soak", "production"],
      soakSeconds: 30,
    });
  });

  it.each([
    [["--mode=huge", `--database-url=${URL}`]],
    [["--database-url=mysql://localhost/db"]],
    [[]],
    [[`--database-url=${URL}`, "--suites=9"]],
    [[`--database-url=${URL}`, "--soak-seconds=0"]],
    [[`--database-url=${URL}`, "--unknown=1"]],
    [[`--database-url=${URL}`, "positional"]],
  ])("refuses %j", (argv) => {
    expect(() => parseCliOptions(argv, {})).toThrow(UsageError);
  });
});

describe("loadtest latency summary", () => {
  it("uses nearest-rank percentiles and leaves the input unsorted", () => {
    const samples = Array.from({ length: 100 }, (_, i) => 100 - i);
    expect(summarizeLatency(samples)).toEqual({
      count: 100,
      p50: 50,
      p95: 95,
      p99: 99,
      max: 100,
      mean: 50.5,
    });
    expect(samples[0]).toBe(100);
  });

  it("answers zeros for no samples and the sample itself for one", () => {
    expect(summarizeLatency([])).toEqual({ count: 0, p50: 0, p95: 0, p99: 0, max: 0, mean: 0 });
    expect(summarizeLatency([7.126])).toEqual({
      count: 1,
      p50: 7.13,
      p95: 7.13,
      p99: 7.13,
      max: 7.13,
      mean: 7.13,
    });
  });
});

describe("loadtest checks", () => {
  it("records passes and failures with what was seen", () => {
    const checks = new Checks();
    expect(checks.equal("same", { a: [1] }, { a: [1] })).toBe(true);
    expect(checks.equal("different", 500, 200)).toBe(false);
    expect(checks.oneOf("allowed", 204, [200, 204])).toBe(true);
    expect(checks.failed).toEqual([
      { name: "different", ok: false, detail: "got 500, expected 200" },
    ]);
  });
});

describe("loadtest request mix generator", () => {
  it("repeats one sequence per seed and stays inside [0, 1)", () => {
    const first = mulberry32(42);
    const second = mulberry32(42);
    const values = Array.from({ length: 1000 }, () => first());
    expect(values).toEqual(Array.from({ length: 1000 }, () => second()));
    expect(values.every((value) => value >= 0 && value < 1)).toBe(true);
    expect(new Set(values).size).toBeGreaterThan(990);
  });
});

describe("loadtest EXPLAIN summary", () => {
  const plan = [
    {
      "Planning Time": 1.5,
      "Execution Time": 12.25,
      Plan: {
        "Node Type": "Nested Loop",
        "Actual Rows": 3,
        "Actual Loops": 1,
        "Actual Total Time": 12,
        "Shared Hit Blocks": 40,
        "Shared Read Blocks": 2,
        Plans: [
          {
            "Node Type": "Index Scan",
            "Index Name": "review_public_product_order",
            "Relation Name": "review",
            Alias: "r",
            "Actual Rows": 3,
            "Actual Loops": 1,
            "Actual Total Time": 0.2,
            "Shared Hit Blocks": 4,
            "Shared Read Blocks": 0,
          },
          {
            "Node Type": "Seq Scan",
            "Relation Name": "decision",
            Alias: "d",
            "Actual Rows": 9,
            "Actual Loops": 1,
            "Actual Total Time": 11,
            "Shared Hit Blocks": 36,
            "Shared Read Blocks": 2,
            Plans: [
              {
                "Node Type": "Seq Scan",
                "Subplan Name": "SubPlan 1",
                "Relation Name": "review_revision",
                "Actual Rows": 0,
                "Actual Loops": 0,
                "Actual Total Time": 0,
              },
              { "Node Type": "Seq Scan", "Relation Name": "tenant", "Actual Loops": 1 },
            ],
          },
        ],
      },
    },
  ];

  it("reports timing, buffers, executed indexes and Seq Scans on guarded relations only", () => {
    const summary = summarizePlan(plan, ["review", "review_revision", "decision"]);
    expect(summary).toMatchObject({
      executionMs: 12.25,
      planningMs: 1.5,
      sharedHitBlocks: 40,
      sharedReadBlocks: 2,
      rootRows: 3,
      seqScans: ["decision", "review_revision"],
      executedSeqScans: ["decision"],
      indexesUsed: ["review_public_product_order"],
    });
    expect(summary.text.split("\n")).toEqual([
      "Nested Loop (rows=3 loops=1 time=12.000ms; hit=40 read=2)",
      "  -> Index Scan using review_public_product_order on review r (rows=3 loops=1 time=0.200ms; hit=4 read=0)",
      "  -> Seq Scan on decision d (rows=9 loops=1 time=11.000ms; hit=36 read=2)",
      "    -> [SubPlan 1] Seq Scan on review_revision (never executed; hit=0 read=0)",
      "    -> Seq Scan on tenant (rows=0 loops=1 time=0.000ms; hit=0 read=0)",
    ]);
  });

  it("refuses output that is not an EXPLAIN (FORMAT JSON) document", () => {
    expect(() => summarizePlan([{ rows: [] }], [])).toThrow(TypeError);
  });
});
