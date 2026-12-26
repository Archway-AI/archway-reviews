import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { loadavg } from "node:os";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { it, expect } from "vitest";
import type pg from "pg";
import { withRepeatableReadTenantTransaction } from "../../src/store/db.ts";
import { decidedReviewPage } from "../../src/store/decided-reviews.ts";
import { readTenantStateWithGeneration } from "../../src/store/tenants.ts";
import { reviewsAppPool } from "../support/db.ts";
import { seedDecidedReviews } from "../support/decided-reviews-fixture.ts";
import { createWorld } from "../support/world.ts";

const checkout = process.env.REVIEWS_INBOX_BASELINE;
const mode = process.env.REVIEWS_INBOX_ARRIVALS;
const expectedBaseline = new Map([
  ["1", "402ddd3b66b5e27dd889b0a5afa505b0116fe569"],
  ["count", "a68244a4b035ca4f0c3f3591bb019c7ae5df8358"],
  ["sets", "277b583dfc04facd988da9e4c0b65701eeca2bed"],
]).get(mode ?? "");
const tasks = [
  { name: "first", tenant: 0, offset: 0 },
  { name: "large", tenant: 1, offset: 0 },
  { name: "deep", tenant: 0, offset: 4000 },
] as const;
const scenarios = [
  { perSecond: 20, delayMs: 0 },
  { perSecond: 80, delayMs: 0 },
  { perSecond: 40, delayMs: 2 },
] as const;
type Side = "baseline" | "candidate";
type Task = (typeof tasks)[number];
type Observation = {
  task: Task["name"];
  index: number;
  lag: number;
  pool: number;
  total: number;
  phases: number[];
};

const now = () => performance.now();

function cleanRevision(cwd: string) {
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  if (git("status", "--porcelain")) throw new Error("Inbox comparisons require a clean checkout");
  return git("rev-parse", "HEAD");
}

function latency(samples: number[]) {
  if (!samples.length) return null;
  const sorted = samples.toSorted((a, b) => a - b);
  const p = (percent: number) => sorted[Math.ceil((percent * sorted.length) / 100) - 1]!;
  return { p50: p(50), p95: p(95), p99: samples.length >= 100 ? p(99) : null, max: sorted.at(-1) };
}

// Start the clock at scheduled arrival. A refused read misses every deadline.
function serviceLevel(completed: number[], offered: number) {
  assert(Number.isSafeInteger(offered) && offered > 0 && completed.length <= offered);
  const sorted = completed.toSorted((a, b) => a - b);
  const deadline = (ms: number) => sorted.filter((elapsed) => elapsed <= ms).length;
  return {
    offered,
    within50Ms: deadline(50),
    within100Ms: deadline(100),
    within250Ms: deadline(250),
    p99Ms: offered >= 100 ? (sorted[Math.ceil(offered * 0.99) - 1] ?? null) : null,
  };
}

it("does not report a fast p99 when fewer than 99% of scheduled reads completed", () => {
  const elapsed = [...Array.from({ length: 117 }, () => 50), 100, 250];
  expect(serviceLevel(elapsed, 120)).toEqual({
    offered: 120,
    within50Ms: 117,
    within100Ms: 118,
    within250Ms: 119,
    p99Ms: 250,
  });
  expect(serviceLevel(elapsed.slice(1), 120).p99Ms).toBeNull();
  expect(serviceLevel([], 120)).toMatchObject({ within250Ms: 0, p99Ms: null });
  expect(serviceLevel([1, 2], 2).p99Ms).toBeNull();
  expect(() => serviceLevel(elapsed, 118)).toThrow();
});

it("keeps small samples out of tail comparisons and counts the slowest reads", () => {
  expect(latency([])).toBeNull();
  expect(latency([1, 3, 2])).toEqual({ p50: 2, p95: 3, p99: null, max: 3 });
  expect(latency(Array.from({ length: 120 }, (_, i) => 120 - i))).toEqual({
    p50: 60,
    p95: 114,
    p99: 119,
    max: 120,
  });
});

it.runIf(!!checkout && !process.env.TEST_DATABASE_URL && !!expectedBaseline)(
  "compares scheduled arrivals under bounded tenant and pool admission",
  async () => {
    const baseline = cleanRevision(checkout!);
    const compareCount = mode !== "1";
    assert.equal(baseline, expectedBaseline);
    console.info(
      JSON.stringify({
        arrivals: "config",
        baseline,
        baselineStatements: compareCount ? 3 : 6,
        candidate: cleanRevision(process.cwd()),
        node: process.version,
      }),
    );
    const path = pathToFileURL(resolve(checkout!, "src/store/decided-reviews.ts")).href;
    const old: typeof import("../../src/store/decided-reviews.ts") = await import(
      /* @vite-ignore */ path
    );
    const methods = { baseline: old.decidedReviewPage, candidate: decidedReviewPage };
    const fixture = await createWorld();
    const app = await reviewsAppPool(fixture.pool, 4);
    const pages = new Map<string, Awaited<ReturnType<typeof decidedReviewPage>>>();
    const tenants: string[] = [];
    const capPerStore = 4;
    const rounds = 4;
    const perTask = 30;

    async function read(side: Side, task: Task, target: number, index: number, delayMs: number) {
      const tenant = tenants[task.tenant]!;
      const start = now();
      let acquired = 0;
      const phases: number[] = [];
      const timedPool = {
        async connect() {
          const client = await app.connect();
          acquired = now();
          return client;
        },
      } as pg.Pool;
      const page = await withRepeatableReadTenantTransaction(timedPool, tenant, async (db) => {
        assert.equal((await readTenantStateWithGeneration(db, tenant))?.state, "active");
        const timedDb = {
          async query(text: string, values?: unknown[]) {
            const before = now();
            const result = await db.query(text, values);
            if (delayMs) await delay(delayMs);
            phases.push(now() - before);
            return result;
          },
        } as Parameters<typeof decidedReviewPage>[0];
        return methods[side](timedDb, tenant, { limit: 25, offset: task.offset });
      });
      const end = now();
      assert.equal(phases.length, side === "baseline" && !compareCount ? 6 : 3);
      assert.equal(page.total, task.tenant === 0 ? 8500 : 34000);
      assert.equal(page.items.length, 25);
      if (!pages.has(task.name)) pages.set(task.name, page);
      else assert.deepEqual(page, pages.get(task.name));
      return {
        task: task.name,
        index,
        lag: start - target,
        pool: acquired - start,
        total: end - target,
        phases,
      };
    }

    async function sample() {
      const { rows } = await fixture.pool.query<{ locks: number; temp: string }>(
        `select temp_bytes as temp, (select count(*)::int from pg_stat_activity
          where datname=current_database() and wait_event_type='Lock') as locks
         from pg_stat_database where datname=current_database()`,
      );
      return rows[0]!;
    }

    try {
      for (const size of [10000, 40000]) {
        const { id } = await fixture.tenant();
        tenants.push(id);
        await seedDecidedReviews(fixture.pool, id, fixture.clock.now(), size);
      }
      await fixture.pool.query("analyze");
      const order: Side[] = ["baseline", "candidate"];
      for (const side of order) for (const task of tasks) await read(side, task, now(), -1, 0);

      for (const { perSecond, delayMs } of scenarios) {
        const observations: Record<Side, Observation[]> = { baseline: [], candidate: [] };
        for (let round = 0; round < rounds; round++) {
          for (const side of round % 2 ? order.toReversed() : order) {
            const pending = new Set<Promise<void>>();
            const inFlight: [number, number] = [0, 0];
            const refused: { task: string; index: number }[] = [];
            const rows: Observation[] = [];
            const failures: unknown[] = [];
            const initial = await sample();
            let peak = 0,
              peakQueue = 0,
              polls = 0,
              lockSamples = 0;
            let monitoring: Promise<void> | undefined;
            const monitor = setInterval(() => {
              if (monitoring) return;
              monitoring = sample()
                .then(({ locks }) => {
                  polls++;
                  if (locks) lockSamples++;
                  peakQueue = Math.max(peakQueue, app.waitingCount);
                })
                .catch((e: unknown) => {
                  failures.push(e);
                })
                .finally(() => {
                  monitoring = undefined;
                });
            }, 40);
            const cpu = process.cpuUsage();
            const origin = now() + 5;
            try {
              for (let index = 0; index < perTask * tasks.length; index++) {
                const task = tasks[(index + round) % tasks.length]!;
                const target = origin + (1000 * index) / perSecond;
                while (now() < target) await delay(Math.max(1, target - now()));
                if (inFlight[task.tenant] >= capPerStore) {
                  refused.push({ task: task.name, index });
                  continue;
                }
                inFlight[task.tenant]++;
                const job = read(side, task, target, index, delayMs)
                  .then((result) => {
                    rows.push(result);
                  })
                  .catch((e: unknown) => {
                    failures.push(e);
                  })
                  .finally(() => {
                    inFlight[task.tenant]--;
                    pending.delete(job);
                  });
                pending.add(job);
                peak = Math.max(peak, pending.size);
                peakQueue = Math.max(peakQueue, app.waitingCount);
              }
              await Promise.all(pending);
            } finally {
              clearInterval(monitor);
              await monitoring;
            }
            const elapsedMs = now() - origin;
            const { user, system } = process.cpuUsage(cpu);
            if (failures.length) throw failures[0];
            const final = await sample();
            assert.equal(rows.length + refused.length, perTask * tasks.length);
            assert(peak <= 2 * capPerStore);
            observations[side].push(...rows);
            console.info(
              JSON.stringify({
                arrivals: "block",
                perSecond,
                delayMs,
                round,
                side,
                rows,
                refused,
                peak,
                peakQueue,
                polls,
                lockSamples,
                elapsedMs,
                completedPerSecond: (rows.length * 1000) / elapsedMs,
                tempByteDelta: Number(final.temp) - Number(initial.temp),
                nodeCpuMs: (user + system) / 1000,
                maxRssKiB: process.resourceUsage().maxRSS,
                load: loadavg(),
              }),
            );
          }
        }
        for (const side of order)
          for (const { name } of tasks) {
            const rows = observations[side].filter((r) => r.task === name);
            console.info(
              JSON.stringify({
                arrivals: "summary",
                perSecond,
                delayMs,
                side,
                task: name,
                admitted: rows.length,
                refused: rounds * perTask - rows.length,
                service: serviceLevel(
                  rows.map((r) => r.total),
                  rounds * perTask,
                ),
                scheduled: latency(rows.map((r) => r.total)),
                lag: latency(rows.map((r) => r.lag)),
                pool: latency(rows.map((r) => r.pool)),
              }),
            );
          }
      }
    } finally {
      await app.end();
      await fixture.close();
    }
  },
  600_000,
);
