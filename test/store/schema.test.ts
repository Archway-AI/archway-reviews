// The database refuses what the app must never write, so a bug in the app cannot store it.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createWorld, reviewInput, type World } from "../support/world.ts";

describe("schema constraints", () => {
  let w: World;
  let tenantId: string;
  let reviewId: string;
  beforeAll(async () => {
    w = await createWorld();
    tenantId = (await w.tenant()).id;
    reviewId = (await w.core.submitReview(tenantId, reviewInput())).reviewId;
  });
  afterAll(() => w.close());

  const refused = (sql: string, params: unknown[] = []) => expect(w.pool.query(sql, params));

  const insertDecisionAs = (actor: {
    kind: string;
    id?: string;
    rule?: string;
    policyVersion?: number;
  }) =>
    w.pool.query(
      `insert into decision (tenant_id, review_id, revision_n, scope, action, actor_kind, actor_id, rule,
         policy_version, state_before, state_after, command_id, at)
       values ($1, $2, 1, 'review', 'publish', $3, $4, $5, $6, 'pending', 'published', gen_random_uuid()::text, now())`,
      [
        tenantId,
        reviewId,
        actor.kind,
        actor.id ?? null,
        actor.rule ?? null,
        actor.policyVersion ?? null,
      ],
    );

  const insertBatch = (status: string) =>
    w.pool.query(
      `insert into import_batch (tenant_id, source, file_hash, status, created_at) values ($1, 'judgeme_csv', 'same-hash', $2, now())`,
      [tenantId, status],
    );

  const insertRequest = (state: string, reason: string | null) =>
    w.pool.query(
      `insert into request (tenant_id, order_id, step, state, exit_reason) values ($1, gen_random_uuid()::text, 'first', $2, $3)`,
      [tenantId, state, reason],
    );

  it("refuses a published review with no published revision", async () => {
    await refused("update review set state = 'published' where id = $1", [
      reviewId,
    ]).rejects.toMatchObject({
      constraint: "review_published_has_revision",
    });
  });

  it("refuses a published revision beyond the current one", async () => {
    await refused("update review set published_revision = 9 where id = $1", [
      reviewId,
    ]).rejects.toMatchObject({
      constraint: "review_revisions_in_order",
    });
  });

  it("refuses a rating outside 1 to 5 and a revision with no content", async () => {
    await refused(
      `insert into review_revision (tenant_id, review_id, n, body, rating, body_hash, submitted_at) values ($1, $2, 2, 'x', 6, 'h', now())`,
      [tenantId, reviewId],
    ).rejects.toThrow();
    await refused(
      `insert into review_revision (tenant_id, review_id, n, submitted_at) values ($1, $2, 3, now())`,
      [tenantId, reviewId],
    ).rejects.toMatchObject({ constraint: "revision_has_content" });
  });

  it("refuses a rule decision with no rule or policy version, and a person decision with a rule", async () => {
    await expect(insertDecisionAs({ kind: "rule" })).rejects.toMatchObject({
      constraint: "decision_actor_shape",
    });
    await expect(insertDecisionAs({ kind: "rule", rule: "deadline" })).rejects.toMatchObject({
      constraint: "decision_actor_shape",
    });
    await expect(
      insertDecisionAs({ kind: "person", id: "p", rule: "deadline", policyVersion: 1 }),
    ).rejects.toMatchObject({ constraint: "decision_actor_shape" });
    await insertDecisionAs({ kind: "rule", rule: "deadline", policyVersion: 1 });
  });

  it("refuses a decision that cites a policy version the tenant does not have", async () => {
    await refused(
      `insert into decision (tenant_id, review_id, revision_n, scope, action, actor_kind, rule, policy_version,
         state_before, state_after, command_id, at)
       values ($1, $2, 1, 'review', 'publish', 'rule', 'deadline', 99, 'pending', 'published', 'pv-99', now())`,
      [tenantId, reviewId],
    ).rejects.toMatchObject({ code: "23503" });
  });

  it("refuses a revert that names no decision, and a revision-scoped unpublish", async () => {
    await refused(
      `insert into decision (tenant_id, review_id, revision_n, scope, action, actor_kind, actor_id,
         state_before, state_after, command_id, at)
       values ($1, $2, 1, 'review', 'revert', 'person', 'p', 'rejected', 'pending', 'rv-1', now())`,
      [tenantId, reviewId],
    ).rejects.toMatchObject({ constraint: "decision_revert_names_target" });
    await refused(
      `insert into decision (tenant_id, review_id, revision_n, scope, action, reason_code, evidence, actor_kind, actor_id,
         state_before, state_after, command_id, at)
       values ($1, $2, 1, 'revision', 'unpublish', 'unrelated', '{}', 'person', 'p', 'published', 'unpublished', 'rv-2', now())`,
      [tenantId, reviewId],
    ).rejects.toMatchObject({ constraint: "decision_revision_scope" });
  });

  it("keeps the import key unique per tenant, and a source id unique per tenant", async () => {
    const other = (await w.core.submitReview(tenantId, reviewInput())).reviewId;
    await w.pool.query("update review set import_key = 'k1' where id = $1", [reviewId]);
    await refused("update review set import_key = 'k1' where id = $1", [
      other,
    ]).rejects.toMatchObject({ code: "23505" });
    await w.pool.query(
      `insert into review_external_ref (tenant_id, review_id, source, source_id) values ($1, $2, 'judgeme', 's1')`,
      [tenantId, reviewId],
    );
    await refused(
      `insert into review_external_ref (tenant_id, review_id, source, source_id) values ($1, $2, 'judgeme', 's1')`,
      [tenantId, other],
    ).rejects.toMatchObject({ code: "23505" });
  });

  it("refuses a file hash twice only while the earlier batch is completed (§7.2)", async () => {
    await insertBatch("failed");
    await insertBatch("failed");
    await insertBatch("completed");
    await expect(insertBatch("completed")).rejects.toMatchObject({ code: "23505" });
    await insertBatch("running");
  });

  it("requires an exit reason on a request exactly when it was not requested (§4.4)", async () => {
    await expect(insertRequest("not_requested", null)).rejects.toMatchObject({
      constraint: "request_exit_reason_iff_not_requested",
    });
    await expect(insertRequest("sent", "no_consent")).rejects.toMatchObject({
      constraint: "request_exit_reason_iff_not_requested",
    });
    await insertRequest("not_requested", "no_consent");
    await insertRequest("scheduled", null);
  });

  it("allows one request per order and step", async () => {
    await w.pool.query(
      `insert into request (tenant_id, order_id, step, state) values ($1, 'o-uniq', 'first', 'scheduled')`,
      [tenantId],
    );
    await expect(
      w.pool.query(
        `insert into request (tenant_id, order_id, step, state) values ($1, 'o-uniq', 'first', 'scheduled')`,
        [tenantId],
      ),
    ).rejects.toMatchObject({ code: "23505" });
    await w.pool.query(
      `insert into request (tenant_id, order_id, step, state) values ($1, 'o-uniq', 'reminder', 'scheduled')`,
      [tenantId],
    );
  });
});
