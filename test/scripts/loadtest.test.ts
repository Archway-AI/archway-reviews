import { describe, expect, it } from "vitest";
import { provisionCluster, type AdminConnect } from "../../scripts/loadtest/bootstrap.ts";
import { CleanupStack } from "../../scripts/loadtest/cleanup.ts";
import { summarizePlan } from "../../scripts/loadtest/explain.ts";
import {
  CONFIG_REFUSAL,
  SUPERUSER_REFUSAL,
  summarizeBootRefusal,
} from "../../scripts/loadtest/suite-production.ts";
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
      workers: 1,
      clients: 32,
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
      workers: 1,
      clients: 32,
    });
  });

  it("reads the HTTP worker count and the soak's virtual clients", () => {
    expect(
      parseCliOptions([`--database-url=${URL}`, "--workers=4", "--clients=64"], {}),
    ).toMatchObject({ workers: 4, clients: 64 });
    expect(parseCliOptions([`--database-url=${URL}`, "--workers=32"], {}).workers).toBe(32);
  });

  it.each([
    [["--mode=huge", `--database-url=${URL}`]],
    [["--database-url=mysql://localhost/db"]],
    [[]],
    [[`--database-url=${URL}`, "--suites=9"]],
    [[`--database-url=${URL}`, "--suites=constructor"]],
    [[`--database-url=${URL}`, "--suites=toString"]],
    [[`--database-url=${URL}`, "--suites=__proto__"]],
    [[`--database-url=${URL}`, "--suites=1,hasOwnProperty"]],
    [[`--database-url=${URL}`, "--suites="]],
    [[`--database-url=${URL}`, "--suites=,"]],
    [[`--database-url=${URL}`, "--soak-seconds=0"]],
    [[`--database-url=${URL}`, "--workers=0"]],
    [[`--database-url=${URL}`, "--workers=33"]],
    [[`--database-url=${URL}`, "--workers=2.5"]],
    [[`--database-url=${URL}`, "--workers="]],
    [[`--database-url=${URL}`, "--clients=0"]],
    [[`--database-url=${URL}`, "--clients=30"]],
    [[`--database-url=${URL}`, "--clients=260"]],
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

describe("loadtest cleanup stack", () => {
  it("releases in reverse order, runs an early release once and reports every failure", async () => {
    const cleanup = new CleanupStack();
    const released: string[] = [];
    cleanup.defer("first", () => released.push("first"));
    cleanup.defer("broken", () => {
      released.push("broken");
      throw new Error("still in use");
    });
    const releaseEarly = cleanup.defer("early", () => released.push("early"));
    cleanup.defer("last", () => released.push("last"));
    await releaseEarly();
    await releaseEarly();
    expect(await cleanup.unwind()).toEqual([{ resource: "broken", message: "still in use" }]);
    expect(await cleanup.unwind()).toEqual([{ resource: "broken", message: "still in use" }]);
    expect(released).toEqual(["early", "last", "broken", "first"]);
    expect(() => cleanup.defer("late", () => {})).toThrow("Cleanup already ran");
  });
});

function fakeCluster(options: {
  readonly appRole?: { rolsuper: boolean; rolbypassrls: boolean };
  readonly refuse?: RegExp;
}) {
  const statements: string[] = [];
  let openConnections = 0;
  const connect: AdminConnect = async () => {
    openConnections += 1;
    return {
      async query(text) {
        statements.push(text.replace(/\s+/g, " "));
        if (options.refuse?.test(text)) throw new Error("refused by the fake cluster");
        if (text.includes("current_user")) return { rows: [{ rolsuper: true }] };
        if (text.includes("rolbypassrls")) {
          return { rows: options.appRole ? [options.appRole] : [] };
        }
        return { rows: [] };
      },
      async end() {
        openConnections -= 1;
      },
    };
  };
  return { connect, statements, openConnections: () => openConnections };
}

const NOLOGIN_APP_ROLE = { rolsuper: false, rolbypassrls: false };
const writes = (statements: readonly string[]) =>
  statements.filter((statement) => !statement.startsWith("select"));

describe("loadtest cluster provisioning", () => {
  const names = { database: "reviews_loadtest_t", role: "reviews_lt_t", password: "pw-marker" };

  it("gives an existing reviews_app to a throwaway login role and never alters or drops it", async () => {
    const cluster = fakeCluster({ appRole: NOLOGIN_APP_ROLE });
    const cleanup = new CleanupStack();
    await provisionCluster(cluster.connect, names, cleanup);
    expect(await cleanup.unwind()).toEqual([]);
    expect(writes(cluster.statements)).toEqual([
      "create role reviews_lt_t login nosuperuser nocreatedb nocreaterole nobypassrls inherit password 'pw-marker'",
      "grant reviews_app to reviews_lt_t",
      "create database reviews_loadtest_t",
      "drop database if exists reviews_loadtest_t with (force)",
      "drop role if exists reviews_lt_t",
    ]);
    expect(cluster.openConnections()).toBe(0);
  });

  it("creates a missing reviews_app as NOLOGIN and drops it last", async () => {
    const cluster = fakeCluster({});
    const cleanup = new CleanupStack();
    await provisionCluster(cluster.connect, names, cleanup);
    expect(await cleanup.unwind()).toEqual([]);
    const written = writes(cluster.statements);
    expect(written[0]).toBe(
      "create role reviews_app nologin nosuperuser nocreatedb nocreaterole noinherit nobypassrls",
    );
    expect(written.at(-1)).toBe("drop role if exists reviews_app");
  });

  it("refuses a reviews_app that has rolsuper or rolbypassrls before creating anything", async () => {
    const cluster = fakeCluster({ appRole: { rolsuper: false, rolbypassrls: true } });
    const cleanup = new CleanupStack();
    await expect(provisionCluster(cluster.connect, names, cleanup)).rejects.toThrow(
      "Refusing to use it",
    );
    expect(await cleanup.unwind()).toEqual([]);
    expect(writes(cluster.statements)).toEqual([]);
  });

  it("drops only the throwaway role when database creation fails", async () => {
    const cluster = fakeCluster({ appRole: NOLOGIN_APP_ROLE, refuse: /^create database/ });
    const cleanup = new CleanupStack();
    await expect(provisionCluster(cluster.connect, names, cleanup)).rejects.toThrow(
      "refused by the fake cluster",
    );
    expect(await cleanup.unwind()).toEqual([]);
    const written = writes(cluster.statements);
    expect(written.some((statement) => /^drop database/i.test(statement))).toBe(false);
    expect(written.at(-1)).toBe("drop role if exists reviews_lt_t");
    expect(cluster.statements.some((statement) => /alter role/i.test(statement))).toBe(false);
    expect(cluster.openConnections()).toBe(0);
  });

  it("waits for an in-flight acquisition during unwind and drops only resources that succeeded", async () => {
    const cleanup = new CleanupStack();
    const events: string[] = [];
    let resolvePending: ((value: string) => void) | undefined;
    const pending = new Promise<string>((resolve) => {
      resolvePending = resolve;
    });
    const acquiring = cleanup.acquire(
      "slow resource",
      () => pending,
      (value) => {
        events.push(`released:${value}`);
      },
    );
    const unwinding = cleanup.unwind();
    expect(cleanup.isUnwinding).toBe(true);
    await expect(
      cleanup.acquire(
        "late resource",
        async () => {
          events.push("should-not-create");
          return "late";
        },
        () => {
          events.push("should-not-release");
        },
      ),
    ).rejects.toThrow("Refusing to acquire late resource");
    resolvePending?.("ok");
    await expect(acquiring).rejects.toThrow("Cleanup interrupted acquisition of slow resource");
    expect(await unwinding).toEqual([]);
    expect(events).toEqual(["released:ok"]);
  });

  it("reports a failed database drop and still drops the throwaway role", async () => {
    const cluster = fakeCluster({ appRole: NOLOGIN_APP_ROLE, refuse: /^drop database/ });
    const cleanup = new CleanupStack();
    await provisionCluster(cluster.connect, names, cleanup);
    expect(await cleanup.unwind()).toEqual([
      { resource: "database reviews_loadtest_t", message: "refused by the fake cluster" },
    ]);
    expect(cluster.statements.at(-1)).toBe("drop role if exists reviews_lt_t");
    expect(cluster.openConnections()).toBe(0);
  });
});

describe("loadtest boot refusal summary", () => {
  const env = {
    DATABASE_URL: "postgres://postgres:SECRET-MARKER-PASSWORD@127.0.0.1:5432/reviews",
    ADMIN_HMAC_SECRET: "SECRET-MARKER-ADMIN-HMAC-0123456789",
    PORT: "3000",
  };

  it("keeps the exit code and the matched rule and drops every byte of stderr", () => {
    const stderr = `REQUIRE_STRICT_DB_ROLE refused startup. Database role postgres has rolsuper.
      connecting to ${env.DATABASE_URL} with ${env.ADMIN_HMAC_SECRET}`;
    const refusal = summarizeBootRefusal(1, stderr, env, SUPERUSER_REFUSAL);
    expect(refusal).toEqual({
      exitCode: 1,
      matchedRule: "strict-db-role-rolsuper",
      secretEchoed: true,
      message: "REQUIRE_STRICT_DB_ROLE refused startup. The database role has rolsuper.",
    });
    expect(JSON.stringify(refusal)).not.toContain("SECRET-MARKER");
  });

  it("withholds stderr that matches no rule, including a password echoed on its own", () => {
    const refusal = summarizeBootRefusal(
      7,
      "password SECRET-MARKER-PASSWORD rejected",
      env,
      CONFIG_REFUSAL,
    );
    expect(refusal).toEqual({
      exitCode: 7,
      matchedRule: null,
      secretEchoed: true,
      message: "No expected refusal message. 40 bytes of stderr withheld.",
    });
  });

  it("reports no echo for a clean refusal", () => {
    expect(
      summarizeBootRefusal(
        1,
        "Reviews startup failed. Check runtime configuration.\n",
        env,
        CONFIG_REFUSAL,
      ),
    ).toEqual({
      exitCode: 1,
      matchedRule: "runtime-configuration",
      secretEchoed: false,
      message: "Reviews startup failed. Check runtime configuration.",
    });
  });
});
