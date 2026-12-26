import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createQaAndAiService, type QaLifecycleEvent } from "../../src/service/qa-and-ai.ts";
import { MAX_ADMIN_ANSWERS_PER_QUESTION } from "../../src/store/qa-and-ai.ts";
import { agent, createWorld, lead, moderator, type World } from "../support/world.ts";

const buyer = { kind: "person", id: "cust-1", role: "verified_buyer" } as const;

describe("admin Q&A answers", () => {
  let w: World;
  let qa: ReturnType<typeof createQaAndAiService>;
  const events: QaLifecycleEvent[] = [];

  beforeAll(async () => {
    w = await createWorld();
    qa = createQaAndAiService({
      pool: w.pool,
      keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
      clock: w.clock,
      onQaEvent: (event) => {
        events.push(event);
      },
    });
  });
  afterAll(() => w.close());

  async function publishedQuestion(tenant?: string) {
    const id = tenant ?? (await w.tenant()).id;
    const q = await qa.submitQuestion(id, {
      productId: "prod-1",
      body: "Does it fit a cup holder?",
    });
    await qa.moderateQuestion(id, q.id, "published", moderator);
    return { id, questionId: q.id };
  }

  async function merchantAnswer(tenant: string, questionId: string, body: string) {
    return qa.answerQuestion(tenant, questionId, { authorKind: "merchant", body }, moderator);
  }

  async function insertBuyerAnswer(tenant: string, questionId: string, body: string) {
    const { rows } = await w.pool.query<{ id: string }>(
      `insert into product_answer
       (tenant_id, question_id, author_kind, author_id, body, state, created_at)
       values ($1, $2, 'verified_buyer', $3, $4, 'published', $5) returning id`,
      [tenant, questionId, buyer.id, body, w.clock.now()],
    );
    return rows[0]!.id;
  }

  const publicAnswerIds = async (tenant: string) =>
    (await qa.listPublishedQa(tenant, "prod-1")).flatMap((q) => q.answers.map((a) => a.id));

  it("lists every answer in every state, oldest first, with the answer count", async () => {
    const { id, questionId } = await publishedQuestion();
    const first = await merchantAnswer(id, questionId, "Yes, it fits most holders.");
    w.clock.advance(1000);
    const second = await merchantAnswer(id, questionId, "Measure the base first, please.");
    await qa.updateAnswer(id, second.id, { state: "hidden" }, moderator);
    const buyerId = await insertBuyerAnswer(id, questionId, "Fit mine fine.");
    await w.pool.query(
      "update product_answer set state = 'erased', body = '[erased]' where id = $1",
      [buyerId],
    );

    const [question] = await qa.listAdminQuestions(id, { state: "all" }, moderator);
    expect(question).toMatchObject({ id: questionId, answerCount: 3 });
    expect(question!.answers.map((a) => [a.id, a.state])).toEqual(
      expect.arrayContaining([
        [first.id, "published"],
        [second.id, "hidden"],
        [buyerId, "erased"],
      ]),
    );
    expect(question!.answers[0]).toMatchObject({
      id: first.id,
      questionId,
      authorKind: "merchant",
      body: "Yes, it fits most holders.",
    });
    const times = question!.answers.map((a) => a.createdAt.getTime());
    expect(times).toEqual(times.toSorted((a, b) => a - b));
  });

  it("returns an empty list for a question with no answers", async () => {
    const { id } = await publishedQuestion();
    const [question] = await qa.listAdminQuestions(id, { state: "all" }, moderator);
    expect(question).toMatchObject({ answers: [], answerCount: 0 });
  });

  it("caps answers per question and still reports the total", async () => {
    const { id, questionId } = await publishedQuestion();
    const extra = 3;
    await w.pool.query(
      `insert into product_answer
       (tenant_id, question_id, author_kind, body, state, created_at)
       select $1, $2, 'merchant', 'Answer ' || n, 'published', $3::timestamptz + n * interval '1 second'
       from generate_series(1, $4::int) n`,
      [id, questionId, w.clock.now(), MAX_ADMIN_ANSWERS_PER_QUESTION + extra],
    );
    const [question] = await qa.listAdminQuestions(id, { state: "all" }, moderator);
    expect(question!.answers).toHaveLength(MAX_ADMIN_ANSWERS_PER_QUESTION);
    expect(question!.answerCount).toBe(MAX_ADMIN_ANSWERS_PER_QUESTION + extra);
    expect(question!.answers[0]!.body).toBe("Answer 1");
  });

  it("hides and republishes an answer on the public read, idempotently", async () => {
    const { id, questionId } = await publishedQuestion();
    const answer = await merchantAnswer(id, questionId, "Yes, it fits most holders.");
    expect(await publicAnswerIds(id)).toEqual([answer.id]);

    const hidden = await qa.updateAnswer(id, answer.id, { state: "hidden" }, moderator);
    expect(hidden.state).toBe("hidden");
    expect(await publicAnswerIds(id)).toEqual([]);
    expect(await qa.updateAnswer(id, answer.id, { state: "hidden" }, moderator)).toMatchObject({
      state: "hidden",
    });

    events.length = 0;
    const shown = await qa.updateAnswer(id, answer.id, { state: "published" }, moderator);
    expect(shown.state).toBe("published");
    expect(await publicAnswerIds(id)).toEqual([answer.id]);
    expect(events).toMatchObject([{ kind: "answer.published", answerId: answer.id }]);

    events.length = 0;
    await qa.updateAnswer(id, answer.id, { state: "published" }, moderator);
    expect(events).toEqual([]);
  });

  it("edits a merchant answer body and applies the reply lint", async () => {
    const { id, questionId } = await publishedQuestion();
    const answer = await merchantAnswer(id, questionId, "Yes, it fits most holders.");

    await expect(
      qa.updateAnswer(id, answer.id, { body: "Say that again and we take legal action." }, lead),
    ).rejects.toMatchObject({ code: "invalid_content", detail: { reason: "reply_lint_blocked" } });
    await expect(qa.updateAnswer(id, answer.id, { body: "x" }, moderator)).rejects.toMatchObject({
      code: "invalid_content",
    });
    await expect(
      qa.updateAnswer(id, answer.id, { body: "Bad\0text here" }, moderator),
    ).rejects.toMatchObject({ code: "invalid_content" });

    const edited = await qa.updateAnswer(
      id,
      answer.id,
      { body: "Yes, it fits holders up to 8 cm wide." },
      moderator,
    );
    expect(edited).toMatchObject({
      body: "Yes, it fits holders up to 8 cm wide.",
      state: "published",
    });
    const [published] = await qa.listPublishedQa(id, "prod-1");
    expect(published!.answers[0]!.body).toBe("Yes, it fits holders up to 8 cm wide.");
  });

  it("refuses to edit a buyer answer body but allows hiding it", async () => {
    const { id, questionId } = await publishedQuestion();
    const buyerId = await insertBuyerAnswer(id, questionId, "Fit mine fine.");
    await expect(
      qa.updateAnswer(id, buyerId, { body: "Edited by the merchant" }, lead),
    ).rejects.toMatchObject({ code: "illegal_transition" });
    await expect(
      qa.updateAnswer(id, buyerId, { body: "Edited by the merchant", state: "hidden" }, lead),
    ).rejects.toMatchObject({ code: "illegal_transition" });
    expect(await publicAnswerIds(id)).toEqual([buyerId]);
    await qa.updateAnswer(id, buyerId, { state: "hidden" }, lead);
    expect(await publicAnswerIds(id)).toEqual([]);
  });

  it("refuses agents, empty patches and erased answers", async () => {
    const { id, questionId } = await publishedQuestion();
    const answer = await merchantAnswer(id, questionId, "Yes, it fits most holders.");
    await expect(qa.updateAnswer(id, answer.id, { state: "hidden" }, agent)).rejects.toMatchObject({
      code: "actor_not_allowed",
    });
    await expect(qa.updateAnswer(id, answer.id, {}, moderator)).rejects.toMatchObject({
      code: "invalid_command",
    });
    await w.pool.query("update product_answer set state = 'erased' where id = $1", [answer.id]);
    await expect(
      qa.updateAnswer(id, answer.id, { state: "published" }, moderator),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("refuses to update an answer for an uninstalled tenant", async () => {
    const { id, questionId } = await publishedQuestion();
    const answer = await merchantAnswer(id, questionId, "Yes, it fits most holders.");
    await w.pool.query("update tenant set uninstalled_at = now() where id = $1", [id]);
    await expect(
      qa.updateAnswer(id, answer.id, { state: "hidden" }, moderator),
    ).rejects.toMatchObject({ code: "illegal_transition", detail: { reason: "tenant_inactive" } });
    const { rows } = await w.pool.query<{ state: string }>(
      "select state from product_answer where id = $1",
      [answer.id],
    );
    expect(rows[0]?.state).toBe("published");
  });

  it("refuses to moderate a question for an uninstalled tenant and sends no event", async () => {
    const { id, questionId } = await publishedQuestion();
    await w.pool.query("update tenant set uninstalled_at = now() where id = $1", [id]);
    const before = events.length;
    await expect(qa.moderateQuestion(id, questionId, "hidden", moderator)).rejects.toMatchObject({
      code: "illegal_transition",
      detail: { reason: "tenant_inactive" },
    });
    await expect(qa.moderateQuestion(id, questionId, "published", moderator)).rejects.toMatchObject(
      { code: "illegal_transition" },
    );
    expect(events.length).toBe(before);
    const { rows } = await w.pool.query<{ state: string }>(
      "select state from product_question where id = $1",
      [questionId],
    );
    expect(rows[0]?.state).toBe("published");
  });

  it("answers 404 for an unknown answer and for another tenant's answer", async () => {
    const a = await publishedQuestion();
    const b = await w.tenant();
    const answer = await merchantAnswer(a.id, a.questionId, "Yes, it fits most holders.");
    await expect(
      qa.updateAnswer(b.id, answer.id, { state: "hidden" }, moderator),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      qa.updateAnswer(a.id, "00000000-0000-4000-8000-000000000000", { state: "hidden" }, moderator),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(await publicAnswerIds(a.id)).toEqual([answer.id]);
  });
});
