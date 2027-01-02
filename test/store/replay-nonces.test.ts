import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMemoryReplayNonceStore } from "../../src/api/console-auth.ts";
import { createPgReplayNonceStore, type ReplayNonceStore } from "../../src/store/replay-nonces.ts";
import { createTestDb, reviewsAppPool, type TestDb } from "../support/db.ts";
import { TestClock } from "../support/world.ts";

const MINUTE = 60_000;

describe("replay nonce stores", () => {
  let db: TestDb;
  let pools: pg.Pool[];

  beforeAll(async () => {
    db = await createTestDb();
    // Two pools as reviews_app stand in for two app processes on one database.
    pools = [await reviewsAppPool(db.pool, 1), await reviewsAppPool(db.pool, 1)];
  });
  afterAll(async () => {
    for (const pool of pools ?? []) await pool.end();
    await db?.drop();
  });

  // Each implementation yields the stores two callers would see: one process's memory shares a
  // store, and Postgres shares the database across processes.
  const implementations: Record<
    string,
    (clock: TestClock) => [ReplayNonceStore, ReplayNonceStore]
  > = {
    memory: (clock) => {
      const store = createMemoryReplayNonceStore(clock);
      return [store, store];
    },
    postgres: (clock) => [
      createPgReplayNonceStore(pools[0]!, clock),
      createPgReplayNonceStore(pools[1]!, clock),
    ],
  };

  describe.each(Object.entries(implementations))("%s", (_name, stores) => {
    it("accepts the first claim and refuses the second until the claim expires", async () => {
      const clock = new TestClock();
      const [first, second] = stores(clock);
      const scope = `scope-${randomUUID()}`;
      const nonce = randomUUID();
      const expiresAt = new Date(clock.now().getTime() + 5 * MINUTE);
      expect(await first.claim(scope, nonce, expiresAt)).toBe(true);
      expect(await second.claim(scope, nonce, expiresAt)).toBe(false);
      expect(await first.claim(scope, nonce, expiresAt)).toBe(false);
      clock.advance(5 * MINUTE);
      expect(await second.claim(scope, nonce, new Date(clock.now().getTime() + MINUTE))).toBe(true);
      expect(await first.claim(scope, nonce, new Date(clock.now().getTime() + MINUTE))).toBe(false);
    });

    it("keeps scopes independent", async () => {
      const clock = new TestClock();
      const [first, second] = stores(clock);
      const nonce = randomUUID();
      const expiresAt = new Date(clock.now().getTime() + MINUTE);
      expect(await first.claim(`a-${nonce}`, nonce, expiresAt)).toBe(true);
      expect(await second.claim(`b-${nonce}`, nonce, expiresAt)).toBe(true);
      expect(await second.claim(`a-${nonce}`, nonce, expiresAt)).toBe(false);
    });
  });

  it("prunes expired Postgres nonces in batches and keeps live ones", async () => {
    // Pruning is global: start long after every other test's claims expired.
    const clock = new TestClock("2027-06-01T00:00:00.000Z");
    const store = createPgReplayNonceStore(pools[0]!, clock);
    const other = createPgReplayNonceStore(pools[1]!, clock);
    const scope = `prune-${randomUUID()}`;
    const live = randomUUID();
    expect(await store.claim(scope, live, new Date(clock.now().getTime() + 60 * MINUTE))).toBe(
      true,
    );
    // Clear the other tests' claims, which all expired months before this clock.
    await store.prune();
    for (let i = 0; i < 3; i++)
      expect(await store.claim(scope, randomUUID(), new Date(clock.now().getTime() + MINUTE))).toBe(
        true,
      );
    clock.advance(MINUTE);
    expect(await store.prune(2)).toBe(2);
    expect(await other.prune()).toBe(1);
    expect(await store.prune()).toBe(0);
    expect(await other.claim(scope, live, new Date(clock.now().getTime() + MINUTE))).toBe(false);
  });
});
