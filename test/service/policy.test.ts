// Done-when: "a fixture policy naming rating is refused" (RV2 §0.3) through the service that saves
// policy versions. The lint itself is tested in test/domain/policy.test.ts.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agent, createWorld, lead, type World } from "../support/world.ts";

describe("publish policy versions", () => {
  let w: World;
  let tenantId: string;
  beforeAll(async () => {
    w = await createWorld();
    tenantId = (await w.tenant()).id;
  });
  afterAll(() => w.close());

  const versions = async () =>
    (
      await w.pool.query(
        "select version from publish_policy where tenant_id = $1 order by version",
        [tenantId],
      )
    ).rows.map((r) => r.version);

  it("starts every tenant on version 1, with a 14-day deadline and no auto-publish", async () => {
    expect(await versions()).toEqual([1]);
    const policy = await w.core.activePolicy(tenantId);
    expect(policy).toMatchObject({
      version: 1,
      config: { deadline_days: 14, auto_publish_clean: false },
    });
  });

  it("refuses a policy that names rating, and saves nothing", async () => {
    const config = (await w.core.activePolicy(tenantId)).config;
    for (const fixture of [
      { ...config, auto_publish: { when: { rating_gte: 4 } } },
      { ...config, publish_when: "stars >= 4" },
      { ...config, checks: { ...config.checks, sentiment: true } },
    ]) {
      await expect(w.core.publishPolicy(tenantId, fixture, lead)).rejects.toMatchObject({
        code: "policy_names_forbidden_signal",
      });
    }
    expect(await versions()).toEqual([1]);
  });

  it("refuses an agent: it proposes, a person approves", async () => {
    const config = (await w.core.activePolicy(tenantId)).config;
    await expect(w.core.publishPolicy(tenantId, config, agent)).rejects.toMatchObject({
      code: "actor_not_allowed",
    });
    await expect(
      w.core.publishPolicy(tenantId, config, { kind: "rule", name: "deadline", policyVersion: 1 }),
    ).rejects.toMatchObject({ code: "actor_not_allowed" });
  });

  it("refuses a deadline longer than 14 days or an unknown key", async () => {
    const config = (await w.core.activePolicy(tenantId)).config;
    await expect(
      w.core.publishPolicy(tenantId, { ...config, deadline_days: 21 }, lead),
    ).rejects.toMatchObject({ code: "policy_invalid" });
    await expect(
      w.core.publishPolicy(tenantId, { ...config, colour: "red" }, lead),
    ).rejects.toMatchObject({ code: "policy_invalid" });
  });

  it("saves a valid policy as the next version, with who approved it, and never edits an old one", async () => {
    const config = (await w.core.activePolicy(tenantId)).config;
    const first = await w.core.publishPolicy(tenantId, { ...config, deadline_days: 10 }, lead);
    expect(first.version).toBe(2);
    expect((await w.core.activePolicy(tenantId)).config.deadline_days).toBe(10);
    const row = (
      await w.pool.query(
        "select approved_by_id, approved_by_role, config from publish_policy where tenant_id = $1 and version = 1",
        [tenantId],
      )
    ).rows[0];
    expect(row.approved_by_id).toBe("system");
    expect(row.config.deadline_days).toBe(14);
  });

  it("gives concurrent saves different version numbers", async () => {
    const t = (await w.tenant()).id;
    const config = (await w.core.activePolicy(t)).config;
    const saved = await Promise.all(
      [1, 2, 3, 4].map((days) => w.core.publishPolicy(t, { ...config, deadline_days: days }, lead)),
    );
    expect(saved.map((s) => s.version).toSorted()).toEqual([2, 3, 4, 5]);
  });
});
