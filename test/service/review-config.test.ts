import { spawnSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_PUBLISH_POLICY } from "../../src/domain/policy.ts";
import { diffConfig, validateConfig, type ReviewsConfig } from "../../src/domain/review-config.ts";
import { agent, createWorld, lead, reviewInput, type World } from "../support/world.ts";

const proposal: ReviewsConfig = {
  schema: "archway.reviews.config.v1",
  publish_policy: { checks: { spam_links: false }, deadline_days: 7 },
};

const run = (input: unknown, ...args: string[]) =>
  spawnSync(process.execPath, ["scripts/reviews-config.ts", ...args], {
    input: JSON.stringify(input),
    encoding: "utf8",
  });

describe("Reviews settings", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  it("validates the same partial JSON offline and refuses invalid or forbidden changes", () => {
    validateConfig(proposal);
    for (const input of [
      { ...proposal, schema: "archway.reviews.config.v2" },
      { ...proposal, tenant_id: "other" },
      { ...proposal, actor: lead },
      { version: 1, shop: { name: "Example" } },
      ...[
        null,
        [],
        { checks: null },
        { checks: [] },
        { checks: { spam_links: "false" } },
        { checks: { custom: true } },
        { deadline_days: 15 },
        { decision_sla_hours: 0 },
        { brand: "store" },
      ].map((publish_policy) => ({ ...proposal, publish_policy })),
    ])
      expect(() => validateConfig(input)).toThrow("policy_invalid");
    expect(() =>
      validateConfig({ ...proposal, publish_policy: { checks: { sentiment: true } } }),
    ).toThrow("policy_names_forbidden_signal");
  });

  it("preserves other settings, changes real screening and restores a saved export", async () => {
    const { id } = await w.tenant();
    await w.core.publishPolicy(
      id,
      {
        ...DEFAULT_PUBLISH_POLICY,
        checks: { ...DEFAULT_PUBLISH_POLICY.checks, profanity: false },
        decision_sla_hours: 24,
      },
      lead,
    );
    const before = await w.core.exportConfig(id);
    const plan = await w.core.planConfig(id, proposal);
    expect(plan.changes).toEqual([
      { path: "publish_policy.checks.spam_links", before: true, after: false },
      { path: "publish_policy.deadline_days", before: 14, after: 7 },
    ]);
    expect(JSON.stringify(await w.core.exportConfig(id))).toBe(JSON.stringify(before));
    const results = await Promise.all(
      [1, 2].map(() => w.core.applyConfig(id, proposal, plan, lead)),
    );
    expect(results.map((r) => r.changed).toSorted()).toEqual([false, true]);
    const after = await w.core.exportConfig(id);
    expect(after).toEqual({ tenant_id: id, revision: 3, config: plan.desired });
    expect(after.config.publish_policy).toMatchObject({
      checks: { profanity: false },
      decision_sla_hours: 24,
    });
    const unchanged = await w.core.planConfig(id, proposal);
    expect(unchanged.changes).toEqual([]);
    expect(await w.core.applyConfig(id, proposal, unchanged, lead)).toEqual({
      version: 3,
      changed: false,
    });
    const submitLink = async (body: string) => {
      const { reviewId } = await w.core.submitReview(
        id,
        reviewInput({ content: { body, rating: 2 } }),
      );
      return (await w.core.moderationItem(id, reviewId)).review;
    };
    expect(await submitLink("see https://one.example")).toMatchObject({
      state: "pending",
      pending: { flags: [] },
    });
    const restore = await w.core.planConfig(id, before.config);
    await w.core.applyConfig(id, before.config, restore, lead);
    expect(await w.core.exportConfig(id)).toEqual({ ...before, revision: 4 });
    expect(await submitLink("see https://two.example")).toMatchObject({
      state: "pending",
      pending: { flags: [{ check: "spam_links" }] },
    });
    expect(await w.core.outbox(id)).toEqual([]);
  });

  it("plans and applies a change to only the auto-publish options and custom words", async () => {
    const { id } = await w.tenant();
    const options = {
      schema: "archway.reviews.config.v1" as const,
      publish_policy: {
        auto_publish_verified_only: true,
        auto_publish_clean_media: true,
        custom_profanity_words: ["blorp"],
      },
    };
    const plan = await w.core.planConfig(id, options);
    expect(plan.changes).toEqual([
      { path: "publish_policy.auto_publish_verified_only", before: null, after: true },
      { path: "publish_policy.auto_publish_clean_media", before: null, after: true },
      { path: "publish_policy.custom_profanity_words", before: null, after: ["blorp"] },
    ]);
    expect(await w.core.applyConfig(id, options, plan, lead)).toMatchObject({ changed: true });
    expect((await w.core.exportConfig(id)).config.publish_policy).toMatchObject(
      options.publish_policy,
    );
    expect((await w.core.planConfig(id, options)).changes).toEqual([]);
  });

  it("binds approval to the person-only path, tenant, revision and requested result", async () => {
    const { id } = await w.tenant();
    const other = (await w.core.createTenant({ host: "commerce", shopKey: "other" })).id;
    const plan = await w.core.planConfig(id, proposal);
    const changed = { ...proposal, publish_policy: { deadline_days: 10 } };
    await expect(w.core.applyConfig(id, proposal, plan, agent)).rejects.toMatchObject({
      code: "actor_not_allowed",
    });
    await expect(w.core.applyConfig(other, proposal, plan, lead)).rejects.toMatchObject({
      code: "command_conflict",
    });
    await expect(
      w.core.applyConfig(other, proposal, { ...plan, tenant_id: other }, lead),
    ).rejects.toMatchObject({ code: "command_conflict" });
    await expect(w.core.applyConfig(id, changed, plan, lead)).rejects.toMatchObject({
      code: "command_conflict",
    });
    const current = await w.core.exportConfig(id);
    const falsified = diffConfig({ ...current, config: plan.desired }, proposal);
    expect(falsified.changes).toEqual([]);
    await expect(w.core.applyConfig(id, proposal, falsified, lead)).rejects.toMatchObject({
      code: "command_conflict",
    });
    await expect(w.core.exportConfig("bad-id")).rejects.toMatchObject({ code: "not_found" });
    expect((await w.core.exportConfig(other)).revision).toBe(1);
    expect((await w.core.exportConfig(id)).revision).toBe(1);
    await w.core.publishPolicy(id, { ...DEFAULT_PUBLISH_POLICY, deadline_days: 5 }, lead);
    await expect(w.core.applyConfig(id, proposal, plan, lead)).rejects.toMatchObject({
      code: "stale_revision",
    });
    expect(await w.core.activePolicy(id)).toMatchObject({
      version: 2,
      config: { deadline_days: 5 },
    });
  });

  it("rolls back a failed save so the approved plan can be retried", async () => {
    let fail = false;
    const isolated = await createWorld({
      beforeCommit() {
        if (fail) throw new Error("interrupted");
      },
    });
    try {
      const { id } = await isolated.tenant();
      const plan = await isolated.core.planConfig(id, proposal);
      fail = true;
      await expect(isolated.core.applyConfig(id, proposal, plan, lead)).rejects.toThrow(
        "interrupted",
      );
      fail = false;
      expect((await isolated.core.exportConfig(id)).revision).toBe(1);
      expect(await isolated.core.applyConfig(id, proposal, plan, lead)).toEqual({
        version: 2,
        changed: true,
      });
    } finally {
      await isolated.close();
    }
  });

  it("matches the service from an offline diff and reports unchanged and invalid input distinctly", async () => {
    const { id } = await w.tenant();
    const current = await w.core.exportConfig(id);
    expect(run(proposal, "validate", "-").status).toBe(0);
    expect(run({}, "validate", "-").status).toBe(1);
    expect(run({ ...current, config: proposal }, "diff", "-", "examples/policy.json").status).toBe(
      1,
    );
    const result = run(current, "diff", "-", "examples/policy.json");
    expect(result.status).toBe(2);
    const plan = JSON.parse(result.stdout);
    expect(plan).toEqual(await w.core.planConfig(id, proposal));
    await w.core.applyConfig(id, proposal, plan, lead);
    expect(run(await w.core.exportConfig(id), "diff", "-", "examples/policy.json").status).toBe(0);
  });
});
