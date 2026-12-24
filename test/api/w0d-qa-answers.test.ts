import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AdminAuthContext } from "../../src/api/admin-profile.ts";
import { createAdminQaAndAiHandler, createPublicQaAndAiHandler } from "../../src/api/qa-and-ai.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createQaAndAiService } from "../../src/service/qa-and-ai.ts";
import { agent, createWorld, moderator, type World } from "../support/world.ts";

const ORIGIN = "https://reviews.example.org";

describe("PATCH /v1/admin/qa/answers/:answerId", () => {
  let w: World;
  let qa: ReturnType<typeof createQaAndAiService>;
  let auth: AdminAuthContext | null;
  let admin: (request: Request) => Promise<Response>;
  let publicRead: (request: Request) => Promise<Response>;

  beforeAll(async () => {
    w = await createWorld();
    qa = createQaAndAiService({
      pool: w.pool,
      keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
      clock: w.clock,
    });
    admin = createAdminQaAndAiHandler({ qaAndAi: qa, authenticate: async () => auth });
    publicRead = createPublicQaAndAiHandler({ pool: w.pool, qaAndAi: qa, clock: w.clock });
  });
  afterAll(() => w.close());

  async function seed() {
    const tenant = await w.tenant();
    const q = await qa.submitQuestion(tenant.id, { productId: "prod-1", body: "Does it fit?" });
    await qa.moderateQuestion(tenant.id, q.id, "published", moderator);
    const answer = await qa.answerQuestion(
      tenant.id,
      q.id,
      { authorKind: "merchant", body: "Yes, it fits most holders." },
      moderator,
    );
    auth = { tenantId: tenant.id, actor: moderator };
    return { tenant, questionId: q.id, answer };
  }

  const patch = (answerId: string, body: unknown) =>
    admin(
      new Request(`${ORIGIN}/v1/admin/qa/answers/${answerId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );

  async function publicAnswers(publicKey: string) {
    const res = await publicRead(
      new Request(`${ORIGIN}/v1/public/${publicKey}/products/prod-1/qa`),
    );
    expect(res.status).toBe(200);
    const rows = (await res.json()) as { answers: { id: string; body: string }[] }[];
    return rows.flatMap((q) => q.answers);
  }

  it("lists answers on GET /v1/admin/qa/questions with the documented shape", async () => {
    const { answer, questionId } = await seed();
    const res = await admin(new Request(`${ORIGIN}/v1/admin/qa/questions?state=published`));
    expect(res.status).toBe(200);
    const [question] = (await res.json()) as Record<string, unknown>[];
    expect(question).toMatchObject({ id: questionId, state: "published", answerCount: 1 });
    expect(question!.answers).toEqual([
      {
        id: answer.id,
        questionId,
        authorKind: "merchant",
        authorDisplayName: null,
        body: "Yes, it fits most holders.",
        state: "published",
        createdAt: expect.any(String),
      },
    ]);
  });

  it("hides and republishes an answer, and the public read follows", async () => {
    const { tenant, answer } = await seed();
    expect((await publicAnswers(tenant.publicKey)).map((a) => a.id)).toEqual([answer.id]);

    const hidden = await patch(answer.id, { state: "hidden" });
    expect(hidden.status).toBe(200);
    expect(await hidden.json()).toMatchObject({ id: answer.id, state: "hidden" });
    expect(await publicAnswers(tenant.publicKey)).toEqual([]);

    const shown = await patch(answer.id, { state: "published" });
    expect(shown.status).toBe(200);
    expect(await shown.json()).toMatchObject({ id: answer.id, state: "published" });
    expect((await publicAnswers(tenant.publicKey)).map((a) => a.id)).toEqual([answer.id]);
  });

  it("edits a merchant body and refuses text the reply lint blocks", async () => {
    const { tenant, answer } = await seed();
    const blocked = await patch(answer.id, { body: "Keep talking and we take legal action." });
    expect(blocked.status).toBe(422);
    expect(await blocked.json()).toMatchObject({
      error: "invalid_content",
      detail: { reason: "reply_lint_blocked" },
    });

    const ok = await patch(answer.id, {
      body: "Yes, holders up to 8 cm wide.",
      state: "published",
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ id: answer.id, body: "Yes, holders up to 8 cm wide." });
    expect((await publicAnswers(tenant.publicKey))[0]!.body).toBe("Yes, holders up to 8 cm wide.");
  });

  it("refuses to edit a buyer's words with 409", async () => {
    const { tenant, questionId } = await seed();
    const { rows } = await w.pool.query<{ id: string }>(
      `insert into product_answer (tenant_id, question_id, author_kind, author_id, body, state, created_at)
       values ($1, $2, 'verified_buyer', 'cust-1', 'Fit mine fine.', 'published', $3) returning id`,
      [tenant.id, questionId, w.clock.now()],
    );
    const res = await patch(rows[0]!.id, { body: "Edited by the merchant" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      error: "illegal_transition",
      detail: { reason: "answer_body_not_editable" },
    });
  });

  it("refuses agents with 403", async () => {
    const { answer, tenant } = await seed();
    auth = { tenantId: tenant.id, actor: agent };
    const res = await patch(answer.id, { state: "hidden" });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: "actor_not_allowed" });
  });

  it("refuses unauthenticated calls, bad bodies and unknown fields", async () => {
    const { answer, tenant } = await seed();
    expect((await patch(answer.id, { state: "hidden" })).status).toBe(200);
    for (const [body, status] of [
      [{}, 400],
      [{ state: "pending" }, 400],
      [{ body: 5 }, 400],
      [{ state: "hidden", authorKind: "merchant" }, 400],
      [{ body: "Fine text here.", leadOverride: true }, 400],
    ] as const) {
      expect((await patch(answer.id, body)).status, JSON.stringify(body)).toBe(status);
    }
    expect(await (await patch(answer.id, { authorKind: "x" })).json()).toMatchObject({
      error: "unknown_field",
    });
    auth = null;
    expect((await patch(answer.id, { state: "published" })).status).toBe(401);
    auth = { tenantId: tenant.id, actor: moderator };
  });

  it("answers 404 for unknown, malformed and cross-tenant answers", async () => {
    const { answer, tenant } = await seed();
    const other = await w.tenant();
    auth = { tenantId: other.id, actor: moderator };
    expect((await patch(answer.id, { state: "hidden" })).status).toBe(404);
    expect((await patch("00000000-0000-4000-8000-000000000000", { state: "hidden" })).status).toBe(
      404,
    );
    expect((await patch("not-a-uuid", { state: "hidden" })).status).toBe(404);
    expect((await publicAnswers(tenant.publicKey)).map((a) => a.id)).toEqual([answer.id]);
  });

  it("has no DELETE route", async () => {
    const { answer } = await seed();
    const res = await admin(
      new Request(`${ORIGIN}/v1/admin/qa/answers/${answer.id}`, { method: "DELETE" }),
    );
    expect(res.status).toBe(404);
  });
});
