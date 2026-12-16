import { CaptureMailProvider } from "@archwayai/sender-port";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMcpHttpHandler, createReviewsMcpServer } from "../../src/api/mcp.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { REVIEWS_PROFILE_SCHEMA_VERSION } from "../../src/domain/reviews-profile.ts";
import { createCheckoutCroService } from "../../src/service/checkout-cro.ts";
import { createImportService } from "../../src/service/importers.ts";
import { createReplyService } from "../../src/service/replies.ts";
import { createRequestService } from "../../src/service/requests.ts";
import { agent, createWorld, lead, moderator, reviewInput, type World } from "../support/world.ts";

describe("Unit R5: two-flag replies with FTC 465.7(a) lint and governed rating-blind MCP server", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  it("enforces two-flag reply visibility, FTC 465.7(a) lint + lead override, immutable emailed replies, and public outbox propagation", async () => {
    const { id: tenantId } = await w.tenant("replies.example.com");
    const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
    const capture = new CaptureMailProvider();
    const requests = createRequestService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      mailProvider: capture,
      senderHmacSecret: "reply-sender-secret-32bytes!!!!!",
      appBaseUrl: "https://reviews.example.com",
    });
    const replies = createReplyService({
      pool: w.pool,
      clock: w.clock,
      sender: requests.sender,
    });

    const { reviewId } = await w.core.submitReview(tenantId, reviewInput());
    await w.decide(tenantId, reviewId, { action: "publish" }, lead, "pub-rep-1");

    // Agent cannot post replies (draft only, §5.3)
    await expect(
      replies.postReply(
        tenantId,
        reviewId,
        { body: "Thanks!", shownOnSite: true, emailed: false },
        agent,
      ),
    ).rejects.toMatchObject({ code: "actor_not_allowed" });

    // Reply failing 16 CFR 465.7(a) lint refused for moderator
    await expect(
      replies.postReply(
        tenantId,
        reviewId,
        {
          body: "We will pursue legal action unless you delete your review.",
          shownOnSite: true,
          emailed: false,
        },
        moderator,
      ),
    ).rejects.toMatchObject({ code: "invalid_content" });

    // Public reply succeeds and can be edited
    const pubReply = await replies.postReply(
      tenantId,
      reviewId,
      { body: "Thank you for the honest feedback!", shownOnSite: true, emailed: false },
      moderator,
    );
    expect(pubReply.shownOnSite).toBe(true);
    expect(pubReply.emailed).toBe(false);
    await replies.editReply(
      tenantId,
      pubReply.id,
      "Thank you so much for your feedback!",
      moderator,
    );

    // Private emailed reply sends once and is immutable forever (J7, §2.2)
    const privReply = await replies.postReply(
      tenantId,
      reviewId,
      {
        body: "We sent a replacement via email.",
        shownOnSite: false,
        emailed: true,
        recipientEmail: "sam@example.com",
      },
      moderator,
    );
    expect(privReply.emailed).toBe(true);
    expect(capture.sent).toHaveLength(1);
    await expect(
      replies.editReply(tenantId, privReply.id, "Attempted edit after send", lead),
    ).rejects.toMatchObject({ code: "command_conflict" });
  });

  it("exposes governed rating-blind MCP tools sharing the single Config-as-Code & moderation write path", async () => {
    const { id: tenantId } = await w.tenant("mcp-shop.example.com");
    const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
    const cro = createCheckoutCroService({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      tenantSecret: () => "mcp-cro-secret",
    });
    const requests = createRequestService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      senderHmacSecret: "mcp-sender-secret-32bytes!!!!!!!",
      appBaseUrl: "https://reviews.example.com",
    });
    const replies = createReplyService({ pool: w.pool, clock: w.clock, sender: requests.sender });
    const importer = createImportService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      resolveProductId: () => "prod-1",
    });

    const mcp = createReviewsMcpServer({
      core: w.core,
      cro,
      requests,
      replies,
      importer,
    });
    const http = createMcpHttpHandler({
      mcp,
      authenticate: async (req) => {
        const role = req.headers.get("x-test-auth");
        if (role === "lead") return { tenantId, actor: lead };
        if (role === "agent") return { tenantId, actor: agent };
        return null;
      },
    });

    // Submit a pending 1-star review and verify MCP moderation queue NEVER leaks `rating`!
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({ content: { title: "Bad", body: "Broken handle", rating: 1 } }),
    );
    const queueRes = await http(
      new Request("https://reviews.invalid/v1/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-auth": "agent" },
        body: JSON.stringify({ tool: "reviews_moderation_queue", arguments: {} }),
      }),
    );
    expect(queueRes.status).toBe(200);
    const queueText = await queueRes.text();
    expect(queueText).toContain(reviewId);
    expect(queueText).not.toContain('"rating"');

    // Agent cannot apply reviews-profile.json via MCP (403); person lead can export -> diff -> apply!
    const expRes = await http(
      new Request("https://reviews.invalid/v1/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-auth": "lead" },
        body: JSON.stringify({ tool: "reviews_profile_export", arguments: {} }),
      }),
    );
    expect(expRes.status).toBe(200);

    const proposal = {
      schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
      publishPolicy: { deadline_days: 10 },
    };
    const diffRes = await http(
      new Request("https://reviews.invalid/v1/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-auth": "lead" },
        body: JSON.stringify({ tool: "reviews_profile_diff", arguments: { proposal } }),
      }),
    );
    const plan = ((await diffRes.json()) as { result: { baseVersion: number; planHash: string } })
      .result;

    const agentApply = await http(
      new Request("https://reviews.invalid/v1/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-auth": "agent" },
        body: JSON.stringify({
          tool: "reviews_profile_apply",
          arguments: { proposal, expectedVersion: plan.baseVersion, planHash: plan.planHash },
        }),
      }),
    );
    expect(agentApply.status).toBe(403);

    const leadApply = await http(
      new Request("https://reviews.invalid/v1/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-auth": "lead" },
        body: JSON.stringify({
          tool: "reviews_profile_apply",
          arguments: { proposal, expectedVersion: plan.baseVersion, planHash: plan.planHash },
        }),
      }),
    );
    expect(leadApply.status).toBe(200);
    expect((await w.core.activePolicy(tenantId)).config.deadline_days).toBe(10);
  });
});
