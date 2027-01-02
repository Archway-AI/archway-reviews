import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_PUBLISH_POLICY } from "../../src/domain/policy.ts";
import {
  DEFAULT_REQUEST_POLICY,
  REVIEWS_PROFILE_SCHEMA_VERSION,
} from "../../src/domain/reviews-profile.ts";
import { requiredRow, withTenantTransaction } from "../../src/store/db.ts";
import { agent, createWorld, lead, reviewInput, type World } from "../support/world.ts";

const pilotFixturePath = join(
  import.meta.dirname,
  "..",
  "..",
  "examples",
  "northwind-goods.reviews-profile.json",
);
const pilotFixture = JSON.parse(readFileSync(pilotFixturePath, "utf8")) as Record<string, unknown>;

const runCli = (input: unknown, ...args: string[]) =>
  spawnSync(process.execPath, ["scripts/reviews-config.ts", ...args], {
    input: JSON.stringify(input),
    encoding: "utf8",
  });

describe("reviews-profile.json service, CLI & PG18 FORCE RLS", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  it("exports, plans, applies, syncs publish_policy & request_policy, and rolls back cleanly", async () => {
    const { id } = await w.core.createTenant({
      host: "commerce",
      shopKey: "northwind-goods.example.com",
    });
    const before = await w.core.exportProfile(id);
    expect(before.version).toBe(1);
    expect(before.profile.schemaVersion).toBe(REVIEWS_PROFILE_SCHEMA_VERSION);

    const plan = await w.core.planProfile(id, pilotFixture);
    expect(plan.changes.length).toBeGreaterThan(0);
    expect(plan.baseVersion).toBe(1);
    // Dry-run plan must not mutate persisted state.
    expect(await w.core.exportProfile(id)).toEqual(before);

    // Concurrent applies of the same approved plan: exactly one writes, the other is an idempotent no-op.
    const results = await Promise.all([
      w.core.applyProfile(id, pilotFixture, plan, lead),
      w.core.applyProfile(id, pilotFixture, plan, lead),
    ]);
    expect(results.map((r) => r.changed).toSorted()).toEqual([false, true]);
    expect(results.every((r) => r.version === 2)).toBe(true);

    const after = await w.core.exportProfile(id);
    expect(after.version).toBe(2);
    expect(after.profile).toEqual(plan.desired);
    const live = await w.pool.query(
      "select config from request_policy where tenant_id = $1 order by version desc limit 1",
      [id],
    );
    expect(live.rows).toEqual([{ config: after.profile.requestPolicy }]);

    // Re-applying exported profile is a zero-diff idempotent no-op.
    const noopPlan = await w.core.planProfile(id, after.profile);
    expect(noopPlan.changes).toEqual([]);
    expect(await w.core.applyProfile(id, after.profile, noopPlan, lead)).toEqual({
      version: 2,
      changed: false,
    });

    // Changing publishPolicy via applyProfile immediately affects live screening.
    const disableLinks = {
      schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
      publishPolicy: { checks: { spam_links: false }, deadline_days: 7 },
    };
    const linkPlan = await w.core.planProfile(id, disableLinks);
    await w.core.applyProfile(id, disableLinks, linkPlan, lead);

    const { reviewId } = await w.core.submitReview(
      id,
      reviewInput({ content: { body: "Check https://example.com now", rating: 3 } }),
    );
    const modItem = await w.core.moderationItem(id, reviewId);
    expect(modItem.review.pending.flags).toEqual([]);

    // Active publish_policy table and request_policy table stayed in sync.
    const active = await w.core.activePolicy(id);
    expect(active.config.checks.spam_links).toBe(false);
    expect(active.config.deadline_days).toBe(7);

    // Rollback to `before.profile`.
    const rollbackPlan = await w.core.planProfile(id, before.profile);
    const rolledBack = await w.core.applyProfile(id, before.profile, rollbackPlan, lead);
    expect(rolledBack).toEqual({ version: 4, changed: true, ratingSyncQueued: 0 });
    expect((await w.core.exportProfile(id)).profile).toEqual(before.profile);
  });

  it("exports and updates a legacy rating banner while refusing it as a new proposal", async () => {
    const { id } = await w.tenant();
    const { profile } = await w.core.exportProfile(id);
    const block = {
      type: "rating_banner",
      scoreMode: "fixed",
      fallbackScore: "4.9",
      minReviewsToShow: 0,
      countFormat: "exact",
      maxStars: 5,
      starStyle: "stars",
      starColor: "#FFFFFF",
      backgroundColor: "#000000",
      labelTemplate: "50,000 Reviews",
    };
    const legacy = {
      ...profile,
      checkoutCro: {
        blocks: [{ id: "rating", enabled: true, slot: "before_pay_button", order: 1, block }],
        experiments: [],
      },
    };
    await withTenantTransaction(w.pool, id, async (db) => {
      await db.query(
        `insert into tenant_profile_revision
           (tenant_id, version, profile, profile_sha256, approved_by_id, approved_by_role, created_at)
         values ($1, 2, $2, 'legacy', 'lead-1', 'lead', $3)`,
        [id, JSON.stringify(legacy), w.clock.now()],
      );
    });

    const current = await w.core.exportProfile(id);
    const banner = current.profile.checkoutCro.blocks[0]?.block;
    expect(banner).toMatchObject({
      scoreMode: "live",
      minReviewsToShow: 1,
      labelTemplate: "{count} reviews",
    });
    expect(banner).not.toHaveProperty("fallbackScore");

    const update = { schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION, widgets: { pageSize: 25 } };
    const plan = await w.core.planProfile(id, update);
    const invalid = { code: "profile_invalid" };
    await expect(w.core.planProfile(id, legacy)).rejects.toMatchObject(invalid);
    await expect(w.core.applyProfile(id, legacy, plan, lead)).rejects.toMatchObject(invalid);
    await expect(w.core.applyProfile(id, update, plan, lead)).resolves.toEqual({
      version: 3,
      changed: true,
      ratingSyncQueued: 0,
    });
    expect((await w.core.exportProfile(id)).profile).toMatchObject({
      widgets: { pageSize: 25 },
      checkoutCro: current.profile.checkoutCro,
    });
    await expect(w.core.applyProfile(id, update, plan, lead)).resolves.toEqual({
      version: 3,
      changed: false,
    });
  });

  it("backfills a pre-0003 profile from live policies and supports an approved retry", async () => {
    const now = w.clock.now();
    const legacy = {
      schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
      publishPolicy: { deadline_days: 5 },
      requestPolicy: { delayDays: 3 },
    };
    const { rows } = await w.pool.query<{ id: string }>(
      `insert into tenant (host, shop_key, public_key, created_at)
       values ('commerce', 'old.example.com', 'pk_pre0003_legacy_backfill', $1)
       returning id`,
      [now],
    );
    const { id } = requiredRow(rows);
    await withTenantTransaction(w.pool, id, async (db) => {
      await db.query(
        `insert into publish_policy (tenant_id, version, config, approved_by_id, approved_by_role, created_at)
         values ($1, 1, $2::jsonb, 'lead-1', 'lead', $3)`,
        [id, JSON.stringify({ ...DEFAULT_PUBLISH_POLICY, deadline_days: 5 }), now],
      );
      await db.query(
        `insert into request_policy (tenant_id, version, config, approved_by_id, approved_by_role, created_at)
         values ($1, 1, $2::jsonb, 'lead-1', 'lead', $3)`,
        [id, JSON.stringify({ ...DEFAULT_REQUEST_POLICY, delayDays: 3 }), now],
      );
    });
    const before = await w.core.exportProfile(id);
    expect(before.version).toBe(1);
    const plan = await w.core.planProfile(id, pilotFixture);
    expect(plan.baseVersion).toBe(1);
    await expect(w.core.applyProfile(id, pilotFixture, plan, lead)).resolves.toEqual({
      version: 2,
      changed: true,
      ratingSyncQueued: 0,
    });
    const baseline = await w.pool.query(
      "select profile from tenant_profile_revision where tenant_id = $1 and version = 1",
      [id],
    );
    expect(baseline.rows).toEqual([{ profile: before.profile }]);
    expect(before.profile).toMatchObject({ ...legacy, host: { kind: "commerce" } });
    await expect(w.core.applyProfile(id, pilotFixture, plan, lead)).resolves.toEqual({
      version: 2,
      changed: false,
    });
  });

  it("rejects an approved profile that changes the tenant's registered host", async () => {
    const { id } = await w.tenant();
    const before = await w.core.exportProfile(id);
    const plan = await w.core.planProfile(id, pilotFixture);
    await expect(w.core.applyProfile(id, pilotFixture, plan, lead)).rejects.toMatchObject({
      code: "invalid_command",
    });
    expect(await w.core.exportProfile(id)).toEqual(before);
  });

  it("enforces person-only approval, optimistic concurrency, and tenant/plan binding", async () => {
    const { id } = await w.core.createTenant({ host: "commerce", shopKey: "competing-profile" });
    const other = (await w.core.createTenant({ host: "commerce", shopKey: "other-profile" })).id;
    const plan = await w.core.planProfile(id, pilotFixture);

    await expect(w.core.applyProfile(id, pilotFixture, plan, agent)).rejects.toMatchObject({
      code: "actor_not_allowed",
    });
    await expect(w.core.applyProfile(other, pilotFixture, plan, lead)).rejects.toMatchObject({
      code: "command_conflict",
    });
    await expect(
      w.core.applyProfile(id, { schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION }, plan, lead),
    ).rejects.toMatchObject({ code: "command_conflict" });

    // Apply a competing profile edit so `plan` becomes stale.
    const competing = {
      schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
      publishPolicy: { deadline_days: 5 },
    };
    const competingPlan = await w.core.planProfile(id, competing);
    await w.core.applyProfile(id, competing, competingPlan, lead);

    await expect(w.core.applyProfile(id, pilotFixture, plan, lead)).rejects.toMatchObject({
      code: "stale_revision",
    });
  });

  it("enforces PG18 FORCE ROW LEVEL SECURITY on request policies and append-only profile revisions", async () => {
    const t1 = await w.tenant("rls-shop-1.myshopify.com");
    const t2 = await w.tenant("rls-shop-2.myshopify.com");

    const client = await w.pool.connect();
    try {
      await client.query(`
        do $$
        begin
          if not exists (select 1 from pg_roles where rolname = 'reviews_rls_tester') then
            create role reviews_rls_tester nosuperuser nocreatedb nocreaterole nobypassrls;
          end if;
        end $$;
      `);
      await client.query("grant usage on schema public to reviews_rls_tester");
      await client.query(
        "grant select, insert, update, delete on tenant_profile_revision, request_policy to reviews_rls_tester",
      );

      await client.query("begin");
      await client.query("set local role reviews_rls_tester");

      // Without app.workspace_id set, zero rows are visible and inserts fail closed.
      const noneVisible = await client.query("select tenant_id from tenant_profile_revision");
      expect(noneVisible.rows).toEqual([]);
      expect((await client.query("select tenant_id from request_policy")).rows).toEqual([]);

      // With app.workspace_id = t1.id, only t1 rows are visible.
      await client.query("select set_config('app.workspace_id', $1, true)", [t1.id]);
      const onlyT1 = await client.query<{ tenant_id: string }>(
        "select tenant_id from tenant_profile_revision",
      );
      expect(onlyT1.rows.length).toBeGreaterThanOrEqual(1);
      expect(onlyT1.rows.every((row) => row.tenant_id === t1.id)).toBe(true);

      expect((await client.query("select tenant_id from request_policy")).rows).toEqual([
        { tenant_id: t1.id },
      ]);
      expect(
        (await client.query("update tenant_profile_revision set approved_by_id = 'changed'"))
          .rowCount,
      ).toBe(0);
      expect((await client.query("delete from tenant_profile_revision")).rowCount).toBe(0);

      await client.query("savepoint request_policy_insert");
      await expect(
        client.query(
          `insert into request_policy (tenant_id, version, config, approved_by_id, approved_by_role, created_at)
          values ($1, 99, '{}'::jsonb, 'u', 'lead', now())`,
          [t2.id],
        ),
      ).rejects.toMatchObject({ code: "42501" });
      await client.query("rollback to savepoint request_policy_insert");

      // Attempting to insert a row for t2 while scoped to t1 fails with RLS violation (42501).
      await expect(
        client.query(
          `insert into tenant_profile_revision (tenant_id, version, profile, profile_sha256, approved_by_id, approved_by_role, created_at)
           values ($1, 99, '{}'::jsonb, 'deadbeef', 'u', 'lead', now())`,
          [t2.id],
        ),
      ).rejects.toMatchObject({ code: "42501" });
    } finally {
      await client.query("rollback");
      client.release();
    }
  });

  it("supports reviews-profile.json in scripts/reviews-config.ts CLI offline validate and diff", async () => {
    const { id } = await w.core.createTenant({
      host: "commerce",
      shopKey: "cli-profile.example.com",
    });
    const current = await w.core.exportProfile(id);

    expect(runCli(pilotFixture, "validate", "-").status).toBe(0);
    expect(
      runCli(
        { schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION, host: { apiKey: "bad" } },
        "validate",
        "-",
      ).status,
    ).toBe(1);

    const diffRes = runCli(current, "diff", "-", pilotFixturePath);
    expect(diffRes.status).toBe(2);
    const cliPlan = JSON.parse(diffRes.stdout);
    expect(cliPlan).toEqual(await w.core.planProfile(id, pilotFixture));

    await w.core.applyProfile(id, pilotFixture, cliPlan, lead);
    const afterExport = await w.core.exportProfile(id);
    expect(runCli(afterExport, "diff", "-", pilotFixturePath).status).toBe(0);
  });
});
