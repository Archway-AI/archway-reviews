import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createReviewsWorkerRunner } from "../../src/service/worker-runner.ts";
import {
  getDataRequestExport,
  pruneExpiredDataRequestExports,
  saveDataRequestExport,
} from "../../src/store/data-request-exports.ts";
import { createPgReplayNonceStore } from "../../src/store/replay-nonces.ts";
import { createWorld, type World } from "../support/world.ts";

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

const minutes = (n: number) => n * 60_000;

describe("replay nonce retention", () => {
  it("prunes expired nonces once per tick, however many tenants there are", async () => {
    await w.tenant();
    await w.tenant();
    const store = createPgReplayNonceStore(w.pool, w.clock);
    const soon = new Date(w.clock.now().getTime() + minutes(5));
    const later = new Date(w.clock.now().getTime() + minutes(60));
    expect(await store.claim("admin-hmac", "expires-soon-1", soon)).toBe(true);
    expect(await store.claim("console-s2s", "expires-soon-2", soon)).toBe(true);
    expect(await store.claim("admin-hmac", "still-live", later)).toBe(true);
    const prune = vi.fn(() => store.prune());

    w.clock.advance(minutes(10));
    const tick = await runner({ replayNonces: { prune } }).runTick();

    expect(prune).toHaveBeenCalledTimes(1);
    expect(tick.replayNoncesPruned).toBe(2);
    expect(tick.errors).toBe(0);
    expect(await store.claim("admin-hmac", "still-live", later)).toBe(false);
    expect((await runner({ replayNonces: store }).runTick()).replayNoncesPruned).toBeUndefined();
  });

  it("counts a failed prune as an error and still runs the tenant stages", async () => {
    const onError = vi.fn();
    const sweepDeadlines = vi.fn(w.core.sweepDeadlines);
    const tick = await runner({
      core: { ...w.core, sweepDeadlines },
      replayNonces: { prune: () => Promise.reject(new Error("database unavailable")) },
      onError,
    }).runTick();
    expect(tick.errors).toBe(1);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ stage: "replayNonces" }));
    expect(sweepDeadlines).toHaveBeenCalled();
  });
});

const save = (tenantId: string, expiresInMs: number) =>
  saveDataRequestExport(w.pool, {
    tenantId,
    shopifyDataRequestId: null,
    payload: { reviews: [] },
    reviewCount: 0,
    questionCount: 0,
    samplingCount: 0,
    createdAt: w.clock.now(),
    expiresAt: new Date(w.clock.now().getTime() + expiresInMs),
  });

/** Expired exports are hidden from reads, so the count of rows proves the delete. */
const rows = async (tenantId: string) =>
  (
    await w.pool.query(
      "select count(*)::int as n from customer_data_request_export where tenant_id = $1",
      [tenantId],
    )
  ).rows[0].n as number;

describe("data request export retention", () => {
  const dataRequestExports = {
    pruneExpired: (tenantId: string) =>
      pruneExpiredDataRequestExports(w.pool, tenantId, w.clock.now()),
  };

  it("deletes each tenant's expired exports and keeps live ones, a redacted tenant's included", async () => {
    const active = (await w.tenant()).id;
    const redacted = (await w.tenant()).id;
    await save(active, minutes(5));
    const lasting = await save(active, minutes(120));
    await save(redacted, minutes(5));
    await w.pool.query(
      "update tenant set redact_requested_at = $2, redacted_at = $2 where id = $1",
      [redacted, w.clock.now()],
    );

    w.clock.advance(minutes(10));
    const tick = await runner({ dataRequestExports }).runTick();

    expect(tick.errors).toBe(0);
    expect(tick.dataRequestExportsPruned).toBe(2);
    expect(await rows(active)).toBe(1);
    expect(await rows(redacted)).toBe(0);
    expect(await getDataRequestExport(w.pool, active, lasting.id, w.clock.now())).not.toBeNull();
  });
});
