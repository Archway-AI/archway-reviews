import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { it } from "vitest";
import { decidedReviewPage, type DecidedReviewFilter } from "../../src/store/decided-reviews.ts";
import { withRepeatableReadTenantTransaction } from "../../src/store/db.ts";
import { reviewsAppPool } from "../support/db.ts";
import { seedDecidedReviews } from "../support/decided-reviews-fixture.ts";
import { createWorld } from "../support/world.ts";

const checkout = process.env.REVIEWS_INBOX_PROFILE_BASELINE;
const r0 = process.env.REVIEWS_INBOX_PROFILE_MODE === "r0";

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

// The 10k fixture has 8,500 results. Only the last two windows should change.
const emptyWindows: readonly DecidedReviewFilter[] = [
  { limit: 25, offset: 0 },
  { limit: 25, offset: 4_000 },
  { limit: 25, offset: 8_490 },
  { limit: 25, offset: 10_000, search: "Title " },
  { limit: 25, offset: 8_500 },
  { limit: 25, offset: 10_000 },
];

// The isolated server is local to this test. Sample only its one query process.
function backend(pid: number, linuxUnits?: { ticksPerSecond: number; pageBytes: number }) {
  assert(Number.isSafeInteger(pid) && pid > 1);
  if (linuxUnits) {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // The process name can contain spaces. Fields after it start at field 3.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(/\s+/);
    const cpuTicks = Number(fields[11]) + Number(fields[12]);
    const rssPages = Number(fields[21]);
    assert(Number.isSafeInteger(cpuTicks) && cpuTicks >= 0);
    assert(Number.isSafeInteger(rssPages) && rssPages > 0);
    return {
      cpuMs: (cpuTicks * 1000) / linuxUnits.ticksPerSecond,
      rssKiB: (rssPages * linuxUnits.pageBytes) / 1024,
    };
  }
  // macOS ps reports cumulative CPU to hundredths of a second and RSS in KiB.
  const output = execFileSync("/bin/ps", ["-p", String(pid), "-o", "time=", "-o", "rss="], {
    encoding: "utf8",
  }).trim();
  const match = /^(\d+):(\d+\.\d+)\s+(\d+)$/.exec(output);
  assert(match);
  return {
    cpuMs: Math.round((Number(match[1]) * 60 + Number(match[2])) * 1000),
    rssKiB: Number(match[3]),
  };
}

it.runIf(
  !!checkout &&
    !process.env.TEST_DATABASE_URL &&
    (process.platform === "darwin" || (r0 && process.platform === "linux")),
)(
  "compares PostgreSQL process time on the local inbox fixture",
  async () => {
    assert(checkout);
    assert.equal(git(checkout, "status", "--porcelain"), "");
    const baseline = git(checkout, "rev-parse", "HEAD");
    const sets = baseline === "277b583dfc04facd988da9e4c0b65701eeca2bed";
    const empty = process.env.REVIEWS_INBOX_PROFILE_EMPTY === "1";
    if (r0) {
      assert(!empty);
      assert.equal(baseline, "89d899f075f73252432b57a8597e1aff9be860e0");
      assert.equal(git(process.cwd(), "status", "--porcelain"), "");
      console.info(
        JSON.stringify({
          profileBaseline: baseline,
          candidate: git(process.cwd(), "rev-parse", "HEAD"),
          mode: "r0",
          platform: process.platform,
          node: process.version,
        }),
      );
    } else if (empty) {
      assert.equal(baseline, "4b625151a7d4db1bd96c82255f6a20d70e7f6379");
      assert.equal(git(process.cwd(), "status", "--porcelain"), "");
      const candidate = git(process.cwd(), "rev-parse", "HEAD");
      console.info(JSON.stringify({ profileBaseline: baseline, candidate, node: process.version }));
    } else {
      if (!sets) assert.equal(baseline, "a68244a4b035ca4f0c3f3591bb019c7ae5df8358");
      console.info(JSON.stringify({ profileBaseline: baseline }));
    }
    const linuxUnits =
      process.platform === "linux"
        ? {
            ticksPerSecond: Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" })),
            pageBytes: Number(execFileSync("getconf", ["PAGESIZE"], { encoding: "utf8" })),
          }
        : undefined;
    if (linuxUnits) {
      assert(Number.isSafeInteger(linuxUnits.ticksPerSecond) && linuxUnits.ticksPerSecond > 0);
      assert(Number.isSafeInteger(linuxUnits.pageBytes) && linuxUnits.pageBytes > 0);
    }
    const checkStatements = empty || r0;
    const { decidedReviewPage: baselinePage } = await import("@inbox-baseline/profile");
    const methods = { baseline: baselinePage, candidate: decidedReviewPage };
    const world = await createWorld();
    const app = await reviewsAppPool(world.pool, 1);
    try {
      const windows = [];
      for (const rows of empty ? [10_000] : [10000, 40000, 20]) {
        const { id } = await world.tenant();
        await seedDecidedReviews(world.pool, id, world.clock.now(), rows);
        const filters: readonly DecidedReviewFilter[] = empty
          ? emptyWindows
          : [{ limit: 25, offset: 0 }];
        for (const filter of filters) windows.push({ id, rows, filter });
      }
      await world.pool.query("analyze");
      for (const { id, rows, filter } of windows)
        await withRepeatableReadTenantTransaction(app, id, async (db) => {
          const pid = (await db.query("select pg_backend_pid() as pid")).rows[0].pid;
          if (empty && filter.offset === 0) {
            const settings = await db.query(
              "select current_setting('work_mem') as memory, current_setting('server_version') as postgres",
            );
            console.info(JSON.stringify(settings.rows[0]));
          }
          const read = (side: keyof typeof methods) => methods[side](db, id, filter);
          async function profile(side: keyof typeof methods) {
            const calls: [string, unknown[] | undefined][] = [];
            const page = await methods[side](
              {
                async query(sql: string, params?: unknown[]) {
                  if (checkStatements) calls.push([sql, params]);
                  const plan = await db.query(
                    "explain (analyze,buffers,format json,timing off) " + sql,
                    params,
                  );
                  const doc = plan.rows[0]["QUERY PLAN"][0];
                  console.info(
                    JSON.stringify({
                      profile: rows,
                      side,
                      ms: doc["Execution Time"],
                      sharedBlocks: doc.Plan["Shared Hit Blocks"] + doc.Plan["Shared Read Blocks"],
                      tempWrites: doc.Plan["Temp Written Blocks"],
                      ...(empty
                        ? {
                            filter,
                            statement: calls.length,
                            tempReads: doc.Plan["Temp Read Blocks"],
                          }
                        : {}),
                    }),
                  );
                  return db.query(sql, params);
                },
              } as Parameters<typeof decidedReviewPage>[0],
              id,
              filter,
            );
            return { page, calls };
          }
          const trial = await profile("candidate");
          const control = await profile("baseline");
          assert.deepEqual(trial.page, control.page);
          const total = filter.search ? 8_000 : (rows * 17) / 20;
          const expected = Math.min(filter.limit, Math.max(0, total - filter.offset));
          if (r0) {
            assert.equal(control.calls.length, 3);
            assert.deepEqual(trial.calls, control.calls);
          } else if (empty) {
            if (!filter.search && expected === 0) {
              assert.equal(control.calls.length, 2);
              assert.deepEqual(trial.calls, control.calls.slice(0, 1));
            } else {
              assert.deepEqual(trial.calls, control.calls);
            }
          }
          const order = ["baseline", "candidate"] as const;
          const rounds = sets || empty ? 6 : 4;
          const reads = empty ? 10 : 30;
          for (let round = 0; round < rounds; round++) {
            for (const side of round % 2 ? order.toReversed() : order) {
              const before = backend(pid, linuxUnits);
              const cpu = process.cpuUsage();
              const start = performance.now();
              for (let i = 0; i < reads; i++) {
                const page = await read(side);
                assert.equal(page.total, total);
                if (checkStatements) assert.equal(page.items.length, expected);
              }
              const elapsedMs = performance.now() - start;
              const { user, system } = process.cpuUsage(cpu);
              const after = backend(pid, linuxUnits);
              console.info(
                JSON.stringify({
                  backend: true,
                  rows,
                  round,
                  side,
                  reads,
                  ...(empty ? { filter } : {}),
                  elapsedMs,
                  nodeCpuMs: (user + system) / 1000,
                  postgresCpuMs: after.cpuMs - before.cpuMs,
                  backendRssKiB: after.rssKiB,
                }),
              );
            }
          }
        });
    } finally {
      await app.end();
      await world.close();
    }
  },
  180000,
);
