import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { it } from "vitest";
import { decidedReviewPage } from "../../src/store/decided-reviews.ts";
import { withRepeatableReadTenantTransaction } from "../../src/store/db.ts";
import { reviewsAppPool } from "../support/db.ts";
import { seedDecidedReviews } from "../support/decided-reviews-fixture.ts";
import { createWorld } from "../support/world.ts";

const checkout = process.env.REVIEWS_INBOX_PROFILE_BASELINE;

// The isolated server is local to this test. Sample only its one query process.
// macOS ps reports cumulative CPU to hundredths of a second and RSS in KiB.
function backend(pid: number) {
  assert(Number.isSafeInteger(pid) && pid > 1);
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

it.runIf(!!checkout && !process.env.TEST_DATABASE_URL && process.platform === "darwin")(
  "compares PostgreSQL process time on the local inbox fixture",
  async () => {
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: checkout, encoding: "utf8" }).trim();
    assert.equal(git("status", "--porcelain"), "");
    const baseline = git("rev-parse", "HEAD");
    const sets = baseline === "277b583dfc04facd988da9e4c0b65701eeca2bed";
    if (!sets) assert.equal(baseline, "a68244a4b035ca4f0c3f3591bb019c7ae5df8358");
    console.info(JSON.stringify({ profileBaseline: baseline }));
    const path = pathToFileURL(resolve(checkout!, "src/store/decided-reviews.ts")).href;
    const original: typeof import("../../src/store/decided-reviews.ts") = await import(
      /* @vite-ignore */ path
    );
    const methods = { baseline: original.decidedReviewPage, candidate: decidedReviewPage };
    const world = await createWorld();
    const app = await reviewsAppPool(world.pool, 1);
    try {
      const stores = [];
      for (const rows of [10000, 40000, 20]) {
        const { id } = await world.tenant();
        await seedDecidedReviews(world.pool, id, world.clock.now(), rows);
        stores.push({ id, rows });
      }
      await world.pool.query("analyze");
      for (const { id, rows } of stores)
        await withRepeatableReadTenantTransaction(app, id, async (db) => {
          const pid = (await db.query("select pg_backend_pid() as pid")).rows[0].pid;
          const read = (side: keyof typeof methods) =>
            methods[side](db, id, { offset: 0, limit: 25 });
          async function profile(side: keyof typeof methods) {
            return methods[side](
              {
                async query(sql: string, params?: unknown[]) {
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
                    }),
                  );
                  return db.query(sql, params);
                },
              } as Parameters<typeof decidedReviewPage>[0],
              id,
              { limit: 25, offset: 0 },
            );
          }
          assert.deepEqual(await profile("candidate"), await profile("baseline"));
          const order = ["baseline", "candidate"] as const;
          const rounds = sets ? 6 : 4;
          for (let round = 0; round < rounds; round++) {
            for (const side of round % 2 ? order.toReversed() : order) {
              const before = backend(pid);
              const cpu = process.cpuUsage();
              const start = performance.now();
              for (let i = 0; i < 30; i++) assert.equal((await read(side)).total, (rows * 17) / 20);
              const elapsedMs = performance.now() - start;
              const { user, system } = process.cpuUsage(cpu);
              const after = backend(pid);
              console.info(
                JSON.stringify({
                  backend: true,
                  rows,
                  round,
                  side,
                  reads: 30,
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
