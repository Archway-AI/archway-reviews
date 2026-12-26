import { CaptureMailProvider } from "@archwayai/sender-port";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAdminModerationHandler } from "../../src/api/admin-moderation.ts";
import type { AdminAuthContext } from "../../src/api/admin-profile.ts";
import { createMcpHttpHandler, createReviewsMcpServer } from "../../src/api/mcp.ts";
import type { Actor } from "../../src/domain/actor.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createReplyService, type ReplyService } from "../../src/service/replies.ts";
import { createRequestService } from "../../src/service/requests.ts";
import { agent, createWorld, lead, moderator, reviewInput, type World } from "../support/world.ts";

const APP = "https://reviews.example.org";
const SENDER_SECRET = "bulk-reply-sender-secret-32bytes";
const items = (ids: readonly string[]) =>
  ids.map((reviewId) => ({ reviewId, expectedRevision: 1 }));

describe("bulk decide and reply edit over HTTP and MCP", () => {
  let w: World;
  let tenantId: string;
  let replies: ReplyService;
  beforeAll(async () => {
    w = await createWorld();
    tenantId = (await w.tenant()).id;
    const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
    const requests = createRequestService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      mailProvider: new CaptureMailProvider(),
      senderHmacSecret: SENDER_SECRET,
      appBaseUrl: "https://reviews.example.com",
    });
    replies = createReplyService({
      pool: w.pool,
      clock: w.clock,
      sender: requests.sender,
      keyring,
      senderHmacSecret: SENDER_SECRET,
    });
  });
  afterAll(() => w.close());

  const as = (actor: Actor) => async (): Promise<AdminAuthContext> => ({ tenantId, actor });
  const http = (actor: Actor) =>
    createAdminModerationHandler({
      clock: w.clock,
      core: w.core,
      requests: {} as never,
      replies,
      authenticate: as(actor),
    });
  const send = (actor: Actor, method: string, path: string, body: unknown) =>
    http(actor)(new Request(`${APP}${path}`, { method, body: JSON.stringify(body) }));
  const bulk = (actor: Actor, body: unknown) =>
    send(actor, "POST", "/v1/admin/moderation/bulk-decide", body);
  const submit = async () => (await w.core.submitReview(tenantId, reviewInput())).reviewId;
  const decisionCount = async () =>
    Number(
      (
        await w.pool.query<{ n: string }>("select count(*) n from decision where tenant_id = $1", [
          tenantId,
        ])
      ).rows[0]?.n,
    );
  const mcp = () =>
    createReviewsMcpServer({
      core: w.core,
      cro: {} as never,
      requests: {} as never,
      replies,
      importer: {} as never,
    });
  const rpc = (actor: Actor, args: unknown) =>
    createMcpHttpHandler({ mcp: mcp(), authenticate: as(actor) })(
      new Request(`${APP}/v1/mcp`, {
        method: "POST",
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "reviews_moderation_bulk_decide", arguments: args },
        }),
      }),
    );
  const edit = (actor: Actor, reviewId: string, replyId: string, body: unknown) =>
    send(actor, "PATCH", `/v1/admin/reviews/${reviewId}/replies/${replyId}`, body);
  const bodyOf = async (replyId: string) =>
    (await w.pool.query<{ body: string }>("select body from reply where id = $1", [replyId]))
      .rows[0]?.body;

  describe("POST /v1/admin/moderation/bulk-decide", () => {
    it("publishes each review and answers 200 with both lists on a partial failure", async () => {
      const ids = [await submit(), await submit()];
      const missing = "55555555-5555-4555-8555-555555555555";
      const before = await decisionCount();
      const response = await bulk(moderator, {
        action: "publish",
        commandId: "http-bulk-1",
        items: items([...ids, missing]),
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        succeeded: { reviewId: string; decision: Record<string, unknown> }[];
        failed: unknown[];
      };
      expect(body.succeeded.map((entry) => entry.reviewId)).toEqual(ids);
      expect(body.succeeded[0]?.decision).toMatchObject({
        action: "publish",
        evidence: null,
        commandId: `http-bulk-1:${ids[0]}`,
      });
      expect(body.failed).toEqual([
        { reviewId: missing, code: "not_found", message: "The review was not found." },
      ]);
      expect(await decisionCount()).toBe(before + 2);
    });

    it("matches the exact command key when a batch uses an uppercase review UUID", async () => {
      const id = (await submit()).toUpperCase();
      const batchId = crypto.randomUUID();
      const before = await decisionCount();
      const response = await bulk(moderator, {
        action: "publish",
        commandId: batchId,
        items: items([id]),
      });
      expect(response.status).toBe(200);
      const path = `/v1/admin/reviews/${id}/timeline?batchId=${batchId}`;
      const history = await send(lead, "GET", path, undefined);
      expect(history.status).toBe(200);
      expect(await history.json()).toMatchObject({
        entries: [{ decision: { action: "publish", commandId: `${batchId}:${id}` } }],
      });
      expect(await decisionCount()).toBe(before + 1);
    });

    it("reads only the named decision and its linked reversal after a replay", async () => {
      const ids = await Promise.all(
        ([1, 5] as const).map(
          async (rating) =>
            (
              await w.core.submitReview(
                tenantId,
                reviewInput({
                  content: { body: "Please reply to shopper@example.com.", rating },
                }),
              )
            ).reviewId,
        ),
      );
      const command = {
        action: "reject",
        commandId: crypto.randomUUID(),
        reason: "personal_info",
        items: items(ids),
      };
      const before = await decisionCount();
      const result = (await (await bulk(moderator, command)).json()) as {
        succeeded: { reviewId: string; decision: { id: string } }[];
      };
      expect(result.succeeded).toHaveLength(2);
      const other = (await w.tenant()).id;
      const foreign = createAdminModerationHandler({
        core: w.core,
        requests: {} as never,
        authenticate: async () => ({ tenantId: other, actor: lead }),
      });
      for (const { reviewId, decision } of result.succeeded) {
        const path = `/v1/admin/reviews/${reviewId}/timeline?decisionId=${decision.id}`;
        const read = (actor: Actor) => send(actor, "GET", path, undefined);
        const batch = `/v1/admin/reviews/${reviewId}/timeline?batchId=${command.commandId}`;
        const byBatch = (actor: Actor) => send(actor, "GET", batch, undefined);
        const first = await read(moderator);
        expect(first.status).toBe(200);
        const receipt = await first.json();
        expect(await (await byBatch(moderator)).json()).toEqual(receipt);
        expect(receipt).toMatchObject({
          reviewId,
          entries: [
            {
              kind: "decision",
              decision: {
                id: decision.id,
                reviewId,
                revisionN: 1,
                action: "reject",
                reason: "personal_info",
                actor: { kind: "person", role: "moderator", id: null },
                evidence: null,
                stateBefore: "pending",
                stateAfter: "rejected",
              },
            },
          ],
        });
        expect(JSON.stringify(receipt)).not.toMatch(/rating|shopper@|person-mod|flagId/);
        for (const actor of [agent, { ...moderator, role: "observer" }]) {
          expect((await read(actor)).status).toBe(403);
          expect((await byBatch(actor)).status).toBe(403);
        }
        expect((await foreign(new Request(APP + path))).status).toBe(404);
        expect((await foreign(new Request(APP + batch))).status).toBe(404);
        expect(
          (
            await send(
              lead,
              "GET",
              batch.replace(command.commandId, crypto.randomUUID()),
              undefined,
            )
          ).status,
        ).toBe(404);
        const wrong = ids.find((id) => id !== reviewId)!;
        expect((await send(lead, "GET", path.replace(reviewId, wrong), undefined)).status).toBe(
          404,
        );
        for (const invalid of [
          path + "&decisionId=" + decision.id,
          batch + "&decisionId=" + decision.id,
          batch + "&batchId=" + command.commandId,
          batch.replace(command.commandId, "invalid"),
          batch.replace(command.commandId, ""),
          path.replace(decision.id, ""),
        ]) {
          expect((await send(lead, "GET", invalid, undefined)).status).toBe(400);
        }
        const undo = await w.core.decide(
          tenantId,
          reviewId,
          { action: "revert", decisionId: decision.id },
          lead,
          "undo-" + decision.id,
        );
        await w.core.decide(
          tenantId,
          reviewId,
          { action: "publish", revision: 1 },
          lead,
          "later-" + decision.id,
        );
        const history = await (await read(lead)).json();
        expect(await (await byBatch(lead)).json()).toEqual(history);
        expect(history).toMatchObject({
          reviewId,
          entries: [
            { decision: { id: decision.id } },
            {
              decision: {
                id: undo.id,
                action: "revert",
                revertsDecisionId: decision.id,
                actor: { id: null, role: "lead" },
              },
            },
          ],
        });
      }
      expect(await (await bulk(moderator, command)).json()).toEqual(result);
      expect(await decisionCount()).toBe(before + 6);
    });

    it("accepts the no-pending-media precondition only on a single publish", async () => {
      const id = await submit();
      const request = {
        action: "publish",
        commandId: "http-recovery",
        requireNoPendingMedia: true,
        items: items([id]),
      };
      const before = await decisionCount();
      for (const invalid of [
        { ...request, requireNoPendingMedia: false },
        { ...request, requireNoPendingMedia: "true" },
        { ...request, action: "reject", reason: "personal_info" },
        { ...request, items: items([id, await submit()]) },
      ])
        expect((await bulk(moderator, invalid)).status).toBe(400);
      expect(await decisionCount()).toBe(before);
      const result = await bulk(moderator, request);
      expect(result.status).toBe(200);
      const original = await result.json();
      expect(original).toMatchObject({ succeeded: [{ reviewId: id }], failed: [] });
      expect(
        await (
          await bulk(moderator, {
            action: "publish",
            commandId: request.commandId,
            items: request.items,
          })
        ).json(),
      ).toEqual(original);
      expect(await decisionCount()).toBe(before + 1);
    });

    it("refuses a non-bulk reason with 400 and the bulk reasons, writing nothing", async () => {
      const id = await submit();
      const before = await decisionCount();
      for (const reason of ["fake", "unrelated"]) {
        const response = await bulk(lead, {
          action: "reject",
          reason,
          commandId: `http-nb-${reason}`,
          items: items([id]),
        });
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({
          error: "reason_not_bulk_allowed",
          detail: {
            reason,
            bulkReasons: ["personal_info", "abusive_or_obscene", "spam_or_advertising"],
          },
        });
      }
      expect(await decisionCount()).toBe(before);
    });

    it("refuses an agent with 403 and a malformed batch with 400", async () => {
      const id = await submit();
      const before = await decisionCount();
      const base = { action: "publish", commandId: "http-shape", items: items([id]) };
      const denied = await bulk(agent, base);
      expect(denied.status).toBe(403);
      expect(await denied.json()).toEqual({ error: "actor_not_allowed" });

      const rating = await bulk(moderator, { ...base, rating: 5 });
      expect(rating.status).toBe(400);
      expect(await rating.json()).toMatchObject({
        error: "unknown_field",
        detail: { field: "rating" },
      });
      const many = Array.from({ length: 51 }, (_, n) => ({
        reviewId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
        expectedRevision: 1,
      }));
      const tooMany = await bulk(moderator, { ...base, items: many });
      expect(tooMany.status).toBe(400);
      expect(await tooMany.json()).toMatchObject({
        error: "invalid_command",
        detail: { field: "items", max: 50 },
      });
      const notJson = await http(moderator)(
        new Request(`${APP}/v1/admin/moderation/bulk-decide`, { method: "POST", body: "{" }),
      );
      expect(notJson.status).toBe(400);
      expect(await decisionCount()).toBe(before);
    });
  });

  describe("reviews_moderation_bulk_decide over MCP", () => {
    it("refuses an agent exactly as reviews_moderation_decide does", async () => {
      const id = await submit();
      const args = { action: "publish", commandId: "mcp-agent", items: items([id]) };
      for (const tool of ["reviews_moderation_decide", "reviews_moderation_bulk_decide"]) {
        await expect(mcp().callTool({ tenantId, actor: agent }, tool, args)).rejects.toMatchObject({
          code: "actor_not_allowed",
        });
      }
      expect(await (await rpc(agent, args)).json()).toMatchObject({
        error: { code: -32001, message: "actor_not_allowed" },
      });
      const list = (await (
        await createMcpHttpHandler({ mcp: mcp(), authenticate: as(agent) })(
          new Request(`${APP}/v1/mcp`, {
            method: "POST",
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
          }),
        )
      ).json()) as { result: { tools: { name: string; annotations: unknown }[] } };
      expect(
        list.result.tools.find((tool) => tool.name === "reviews_moderation_bulk_decide")
          ?.annotations,
      ).toEqual({
        readOnlyHint: false,
        destructiveHint: true,
        personOnly: true,
        approvalRequired: true,
      });
    });

    it("runs the same service for a person, refusals included", async () => {
      const id = await submit();
      const before = await decisionCount();
      const result = (await mcp().callTool(
        { tenantId, actor: moderator },
        "reviews_moderation_bulk_decide",
        {
          action: "publish",
          commandId: "mcp-bulk-1",
          items: items([id]),
        },
      )) as { succeeded: { reviewId: string }[]; failed: unknown[] };
      expect(result).toMatchObject({ succeeded: [{ reviewId: id }], failed: [] });
      expect(await decisionCount()).toBe(before + 1);

      const refused = await rpc(lead, {
        action: "reject",
        reason: "fake",
        commandId: "mcp-bulk-2",
        items: items([await submit()]),
      });
      expect(await refused.json()).toMatchObject({
        error: {
          code: -32602,
          message: "reason_not_bulk_allowed",
          data: { detail: { reason: "fake" } },
        },
      });
      const legacy = await createMcpHttpHandler({ mcp: mcp(), authenticate: as(lead) })(
        new Request(`${APP}/v1/mcp`, {
          method: "POST",
          body: JSON.stringify({
            tool: "reviews_moderation_bulk_decide",
            arguments: {
              action: "publish",
              commandId: "mcp-bulk-3",
              rating: 1,
              items: items([id]),
            },
          }),
        }),
      );
      expect(legacy.status).toBe(400);
      expect(await legacy.json()).toMatchObject({ ok: false, error: "unknown_field" });
      expect(await decisionCount()).toBe(before + 1);
    });
  });

  describe("PATCH /v1/admin/reviews/:reviewId/replies/:replyId", () => {
    let reviewId: string;
    let replyId: string;
    beforeAll(async () => {
      reviewId = await submit();
      await w.decide(tenantId, reviewId, { action: "publish" }, lead, "reply-edit-pub");
      replyId = (
        await replies.postReply(
          tenantId,
          reviewId,
          { body: "Thanks for the review!", shownOnSite: true, emailed: false },
          moderator,
        )
      ).id;
    });

    it("edits a public reply and answers with the reply record", async () => {
      const response = await edit(moderator, reviewId, replyId, {
        body: "Thank you so much for the review!",
      });
      expect(response.status).toBe(200);
      const reply = (await response.json()) as Record<string, unknown>;
      expect(reply).toMatchObject({
        id: replyId,
        reviewId,
        shownOnSite: true,
        emailed: false,
        body: "Thank you so much for the review!",
      });
      expect(reply.editedAt).not.toBeNull();
      expect(Object.keys(reply).toSorted()).toEqual([
        "authorId",
        "body",
        "editedAt",
        "emailed",
        "id",
        "postedAt",
        "reviewId",
        "shownOnSite",
      ]);
    });

    it("refuses a reply that fails the FTC 465.7(a) lint", async () => {
      const response = await edit(moderator, reviewId, replyId, {
        body: "We will pursue legal action unless you delete your review.",
      });
      expect(response.status).toBe(422);
      expect(await response.json()).toMatchObject({
        error: "invalid_content",
        detail: { reason: "reply_lint_blocked" },
      });
      expect(await bodyOf(replyId)).toBe("Thank you so much for the review!");
    });

    it("refuses to edit an emailed reply", async () => {
      const emailed = await replies.postReply(
        tenantId,
        reviewId,
        {
          body: "We sent a replacement.",
          shownOnSite: false,
          emailed: true,
          recipientEmail: "sam@example.com",
        },
        moderator,
      );
      const response = await edit(lead, reviewId, emailed.id, { body: "An edit after sending." });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        error: "command_conflict",
        detail: { reason: "reply_emailed_immutable" },
      });
      expect(await bodyOf(emailed.id)).toBe("We sent a replacement.");
    });

    it("answers 404 when the reply belongs to another review", async () => {
      const other = await submit();
      const response = await edit(moderator, other, replyId, { body: "Moved here?" });
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "not_found" });
      expect(await bodyOf(replyId)).toBe("Thank you so much for the review!");
    });

    it("refuses an agent with 403 and a bad body with 400", async () => {
      const denied = await edit(agent, reviewId, replyId, { body: "Agent edit." });
      expect(denied.status).toBe(403);
      const bad = await edit(moderator, reviewId, replyId, { body: "Ok", leadOverride: "yes" });
      expect(bad.status).toBe(400);
      expect(await bodyOf(replyId)).toBe("Thank you so much for the review!");
    });
  });
});
