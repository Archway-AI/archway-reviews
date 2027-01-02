import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createReviewsWorkerRunner } from "../../src/service/worker-runner.ts";
import { createWorld, DAY, type World } from "../support/world.ts";

let w: World;
beforeAll(async () => {
  w = await createWorld();
});
afterAll(async () => {
  await w.close();
});

function runner(overrides: Partial<Parameters<typeof createReviewsWorkerRunner>[0]> = {}) {
  return createReviewsWorkerRunner({
    pool: w.pool,
    clock: w.clock,
    core: w.core,
    cro: { refreshDailyRollups: async () => ({ upsertedRows: 0 }) },
    requests: null,
    ...overrides,
  });
}

describe("worker leader lock", () => {
  it("skips the tick while another runner holds the lock, then runs once it is free", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let entered!: () => void;
    const started = new Promise<void>((resolve) => (entered = resolve));
    const firstJobs = vi.fn(async () => {
      entered();
      await gate;
      return 1;
    });
    const secondJobs = vi.fn(async () => 2);
    const first = runner({ leaderLock: true, requests: { processDueJobs: firstJobs } });
    const second = runner({ leaderLock: true, requests: { processDueJobs: secondJobs } });

    const firstTick = first.runTick();
    await started;
    const skipped = await second.runTick();
    expect(skipped.skipped).toBe("not_leader");
    expect(skipped.requestsProcessed).toBe(0);
    expect(secondJobs).not.toHaveBeenCalled();

    release();
    expect((await firstTick).skipped).toBeUndefined();

    const ran = await second.runTick();
    expect(ran.skipped).toBeUndefined();
    expect(ran.requestsProcessed).toBe(2);
    expect(secondJobs).toHaveBeenCalledTimes(1);
  });

  it("frees the lock after a tick whose stage fails", async () => {
    const failing = runner({
      leaderLock: true,
      requests: {
        processDueJobs: async () => {
          throw new Error("boom");
        },
      },
    });
    const other = runner({ leaderLock: true, requests: { processDueJobs: async () => 3 } });
    expect((await failing.runTick()).errors).toBe(1);
    expect((await other.runTick()).requestsProcessed).toBe(3);
  });

  it("does not take the lock unless asked", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let entered!: () => void;
    const started = new Promise<void>((resolve) => (entered = resolve));
    const holder = runner({
      leaderLock: true,
      requests: {
        processDueJobs: async () => {
          entered();
          await gate;
          return 0;
        },
      },
    });
    const unlocked = runner({ requests: { processDueJobs: async () => 5 } });
    const held = holder.runTick();
    await started;
    expect((await unlocked.runTick()).requestsProcessed).toBe(5);
    release();
    await held;
  });
});

describe("worker tick budget", () => {
  it("stops before the next stage once a stage exceeds the budget", async () => {
    let nowMs = 0;
    const incentives = vi.fn(async () => 1);
    const sweep = vi.fn(async () => []);
    const tick = runner({
      tickBudgetMs: 1000,
      wallNowMs: () => nowMs,
      requests: {
        processDueJobs: async () => {
          nowMs += 1500;
          return 1;
        },
      },
      incentiveAutomation: { processDueJobs: incentives },
      core: { ...w.core, sweepDeadlines: sweep },
    });
    const summary = await tick.runTick();
    expect(summary.requestsProcessed).toBe(1);
    expect(incentives).not.toHaveBeenCalled();
    expect(sweep).not.toHaveBeenCalled();
  });
});

describe("worker once-per-day retention", () => {
  it("purges each tenant once per day and again after the day changes", async () => {
    await w.tenant();
    const purgeExpired = vi.fn(async () => undefined);
    const tick = runner({
      attribution: { refreshDailyRollups: async () => undefined, purgeExpired },
    });
    await tick.runTick();
    const first = purgeExpired.mock.calls.length;
    expect(first).toBeGreaterThan(0);
    await tick.runTick();
    expect(purgeExpired).toHaveBeenCalledTimes(first);
    w.clock.advance(DAY);
    await tick.runTick();
    expect(purgeExpired.mock.calls.length).toBe(first * 2);
    await tick.runTick();
    expect(purgeExpired.mock.calls.length).toBe(first * 2);
  });
});
