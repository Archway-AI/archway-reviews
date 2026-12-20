import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  REVIEWS_CONFIG_SCHEMA_ID,
  REVIEWS_CONFIG_SCHEMA_VERSION,
} from "../../src/domain/config-v1.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createReviewsConfigService } from "../../src/service/config-v1.ts";
import { lockTenantConfig } from "../../src/store/config-v1.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { agent, createWorld, type World } from "../support/world.ts";

describe("config dry run", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  it("runs while another transaction holds the tenant config lock", async () => {
    const { id } = await w.tenant();
    const configV1 = createReviewsConfigService({
      pool: w.pool,
      clock: w.clock,
      keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
    });
    const change = {
      schema: REVIEWS_CONFIG_SCHEMA_ID,
      schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
      resources: { publish_policy: { deadline_days: 5 } },
    };
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => (locked = resolve));
    const holder = withTenantTransaction(w.pool, id, async (db) => {
      await lockTenantConfig(db, id);
      locked();
      await held;
    });
    await isLocked;
    try {
      const outcome = await Promise.race([
        configV1.applyConfigV1(id, agent, change, { dryRun: true, idempotencyKey: "probe-key" }),
        new Promise((resolve) => setTimeout(() => resolve("blocked"), 3000)),
      ]);
      expect(outcome).toMatchObject({ dry_run: true, applied: false });
    } finally {
      release();
      await holder;
    }
  });
});
