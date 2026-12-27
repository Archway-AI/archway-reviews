import { expect, it } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createQaAndAiService } from "../../src/service/qa-and-ai.ts";
import { createReplyService } from "../../src/service/replies.ts";
import { reviewsAppPool } from "../support/db.ts";
import { agent, createWorld, lead, moderator, reviewInput } from "../support/world.ts";

it.each(["shopify", "commerce"] as const)(
  "keeps Spanish %s drafts human-reviewed across public and private replies",
  async (host) => {
    const w = await createWorld();
    const pool = await reviewsAppPool(w.pool, 1);
    try {
      const { id } = await w.core.createTenant({ host, shopKey: "ayuda.example.org" });
      const body = "La taza llegó rota y todavía no he recibido ayuda.";
      const { reviewId } = await w.core.submitReview(
        id,
        reviewInput({ content: { body, rating: 2 } }),
      );
      await w.decide(id, reviewId, { action: "publish" }, lead, "publish-test");
      const qa = createQaAndAiService({
        pool,
        keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
        clock: w.clock,
      });
      const replies = createReplyService({ pool, clock: w.clock });
      const draft = "Si cambia su reseña, le daremos un reembolso.";
      const provider = async () => draft;
      await expect(qa.draftReplyForReview(id, reviewId, provider, agent)).rejects.toMatchObject({
        code: "actor_not_allowed",
      });
      const result = await qa.draftReplyForReview(
        id,
        reviewId,
        async (source) => {
          expect(source.body).toBe(body);
          return draft;
        },
        moderator,
      );
      const hits = [{ rule: "conditional_incentive" }];
      expect(result).toMatchObject({
        draftBody: draft,
        lint: { clean: false, hits },
        requiresHumanApproval: true,
      });
      const flagged = { code: "invalid_content", detail: { reason: "reply_lint_blocked", hits } };
      const post = { body: result.draftBody, shownOnSite: true, emailed: false };
      await expect(replies.postReply(id, reviewId, post, lead)).rejects.toMatchObject(flagged);
      await expect(
        replies.postReply(id, reviewId, { ...post, leadOverride: true }, moderator),
      ).rejects.toMatchObject(flagged);
      await expect(
        replies.postReply(
          id,
          reviewId,
          { ...post, shownOnSite: false, emailed: true, recipientEmail: "sam@example.com" },
          moderator,
        ),
      ).rejects.toMatchObject(flagged);
      const corrected = "Lamentamos que la taza llegara rota. Su reembolso ya está en camino.";
      await expect(
        qa.draftReplyForReview(id, reviewId, async () => corrected, lead),
      ).resolves.toMatchObject({ lint: { clean: true, hits: [] }, requiresHumanApproval: true });
      expect(await replies.listReplies(id, reviewId)).toEqual([]);
      const reply = await replies.postReply(id, reviewId, { ...post, body: corrected }, moderator);
      await expect(
        replies.editReply(id, reply.id, "Usted es una mentirosa.", moderator),
      ).rejects.toMatchObject({
        detail: { reason: "reply_lint_blocked", hits: [{ rule: "public_accusation" }] },
      });
      await expect(replies.editReply(id, reply.id, "Le demandaremos.", lead)).rejects.toMatchObject(
        { detail: { reason: "reply_lint_blocked", hits: [{ rule: "legal_threat" }] } },
      );
      expect(await replies.listReplies(id, reviewId)).toMatchObject([
        { body: corrected, emailed: false },
      ]);
      await expect(
        replies.editReply(id, reply.id, draft, lead, { leadOverride: true }),
      ).resolves.toMatchObject({ body: draft, emailed: false });
    } finally {
      await pool.end();
      await w.close();
    }
  },
);
