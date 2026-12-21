import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCollectionHandler } from "../../src/api/collection.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { validateAnswerBody } from "../../src/domain/qa-and-ai.ts";
import { createQaAndAiService } from "../../src/service/qa-and-ai.ts";
import { buildFlowTriggerPayload } from "../../src/service/shopify-flow.ts";
import { createWorld, lead, moderator, reviewInput, type World } from "../support/world.ts";

const buyerActor = { kind: "person", id: "cust-1", role: "verified_buyer" } as const;

describe("verified-buyer Q&A answer hardening", () => {
  let w: World;
  let qa: ReturnType<typeof createQaAndAiService>;
  beforeAll(async () => {
    w = await createWorld();
    qa = createQaAndAiService({
      pool: w.pool,
      keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
      clock: w.clock,
    });
  });
  afterAll(() => w.close());

  async function tenantWithQuestion() {
    const { id } = await w.tenant();
    const { reviewId } = await w.core.submitReview(
      id,
      reviewInput({
        verification: {
          status: "verified_buyer",
          method: "signed_link",
          verifiedAt: w.clock.now(),
        },
      }),
    );
    await w.decide(id, reviewId, { action: "publish" }, lead, "pub-" + id);
    const q = await qa.submitQuestion(id, {
      productId: "prod-1",
      body: "Does it keep tea warm?",
      authorDisplayName: "Ask",
      email: "ask@example.com",
    });
    await qa.moderateQuestion(id, q.id, "published", moderator);
    return { id, questionId: q.id };
  }

  it("rejects HTML, links, emails and phone numbers in buyer answers", () => {
    for (const body of [
      "<b>great</b> mug",
      "See https://spam.example/x for more",
      "visit www.spam.example now",
      "Mail me at buyer@example.org please",
      "Call me on +1 415 555 0132 today",
      "go to shop-deals.com for a deal",
    ]) {
      expect(() => validateAnswerBody(body, "verified_buyer", buyerActor), body).toThrow(
        expect.objectContaining({ code: "invalid_content" }),
      );
    }
    expect(
      validateAnswerBody("Yes, it kept my tea warm for hours.", "verified_buyer", buyerActor),
    ).toBe("Yes, it kept my tea warm for hours.");
  });

  it("allows 3 answers per buyer per question and refuses the 4th, even across hidden ones", async () => {
    const { id, questionId } = await tenantWithQuestion();
    const answer = (n: number) =>
      qa.answerQuestion(
        id,
        questionId,
        { authorKind: "verified_buyer", body: `Answer number ${n} from me` },
        buyerActor,
      );
    await answer(1);
    await answer(2);
    await answer(3);
    await expect(answer(4)).rejects.toMatchObject({ code: "rate_limited" });
    await w.pool.query("update product_answer set state = 'hidden' where tenant_id = $1", [id]);
    await expect(answer(5)).rejects.toMatchObject({ code: "rate_limited" });
    await expect(
      qa.answerQuestion(
        id,
        questionId,
        { authorKind: "verified_buyer", body: "Another buyer here" },
        { ...buyerActor, id: "someone-else" },
      ),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("holds the cap under concurrent requests", async () => {
    const { id, questionId } = await tenantWithQuestion();
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, (_, n) =>
        qa.answerQuestion(
          id,
          questionId,
          { authorKind: "verified_buyer", body: `Concurrent answer ${n}` },
          buyerActor,
        ),
      ),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(3);
    const { rows } = await w.pool.query(
      "select count(*)::int n from product_answer where tenant_id = $1",
      [id],
    );
    expect(rows[0].n).toBe(3);
  });

  it("rate-limits the collect answers route per IP before resolving the token", async () => {
    let resolved = 0;
    const handler = createCollectionHandler({
      collection: {
        resolveVerifiedBuyerByToken: async () => {
          resolved += 1;
          throw Object.assign(new Error("x"), { code: "actor_not_allowed" });
        },
      } as never,
      requests: {} as never,
      qaAndAi: { answerQuestion: async () => ({}) } as never,
      publicRateLimitPerMinute: 2,
    });
    const call = (ip: string) =>
      handler(
        new Request("https://x.test/v1/collect/tok/questions/q1/answers", {
          method: "POST",
          headers: { "x-forwarded-for": ip },
          body: "{}",
        }),
      );
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) statuses.push((await call("203.0.113.9")).status);
    expect(statuses.slice(2)).toEqual([429, 429]);
    expect(statuses[0]).not.toBe(429);
    expect(resolved).toBe(2);
  });
});

describe("Shopify Flow question trigger", () => {
  it("carries IDs only and never the raw question text", () => {
    const payload = buildFlowTriggerPayload({
      handle: "question-submitted",
      productId: "123",
      questionId: "q-1",
    });
    expect(payload).toEqual({
      product_id: "gid://shopify/Product/123",
      "Question ID": "q-1",
    });
  });
});
