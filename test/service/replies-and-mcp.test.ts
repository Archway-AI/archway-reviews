import { CaptureMailProvider } from "@archwayai/sender-port";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMcpHttpHandler, createReviewsMcpServer } from "../../src/api/mcp.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { REVIEWS_PROFILE_SCHEMA_VERSION } from "../../src/domain/reviews-profile.ts";
import { createCheckoutCroService } from "../../src/service/checkout-cro.ts";
import { createImportService } from "../../src/service/importers.ts";
import { createReplyService } from "../../src/service/replies.ts";
import { createRequestService } from "../../src/service/requests.ts";
import { escapeReplyHtml } from "../../src/service/replies.ts";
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

  /** Capture provider that also keeps each message's HTML body. */
  class HtmlCaptureMailProvider extends CaptureMailProvider {
    readonly htmls: string[] = [];
    override async sendRaw(payload: Parameters<CaptureMailProvider["sendRaw"]>[0]) {
      this.htmls.push(payload.html);
      return super.sendRaw(payload);
    }
  }

  async function replyWorld(shop: string) {
    const { id: tenantId } = await w.tenant(shop);
    const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
    const capture = new HtmlCaptureMailProvider();
    const requests = createRequestService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      mailProvider: capture,
      senderHmacSecret: "reply-sender-secret-32bytes!!!!!",
      appBaseUrl: "https://reviews.example.com",
    });
    const replies = createReplyService({ pool: w.pool, clock: w.clock, sender: requests.sender });
    const { reviewId } = await w.core.submitReview(tenantId, reviewInput());
    await w.decide(tenantId, reviewId, { action: "publish" }, lead, `pub-${shop}`);
    const replyCount = async () =>
      Number(
        (
          await w.pool.query<{ n: string }>(
            "select count(*)::text as n from reply where tenant_id = $1",
            [tenantId],
          )
        ).rows[0]!.n,
      );
    return { tenantId, reviewId, capture, requests, replies, replyCount };
  }

  it("[7.2] locks the parent review so a reply racing an erasure is refused", async () => {
    const { tenantId, reviewId, replies, replyCount } = await replyWorld("reply-race.example.com");
    const eraser = await w.pool.connect();
    try {
      await eraser.query("begin");
      await eraser.query("select 1 from review where id = $1 for update", [reviewId]);
      const pending = replies.postReply(
        tenantId,
        reviewId,
        { body: "Thanks for the review!", shownOnSite: true, emailed: false },
        moderator,
      );
      const settled = pending.then(
        () => "posted",
        (e: unknown) => e,
      );
      await new Promise((r) => setTimeout(r, 150));
      await eraser.query("update review set state = 'erased', erased_at = $2 where id = $1", [
        reviewId,
        w.clock.now(),
      ]);
      await eraser.query("commit");
      expect(await settled).toMatchObject({ code: "not_found" });
    } finally {
      await eraser.query("rollback").catch(() => {});
      eraser.release();
    }
    expect(await replyCount()).toBe(0);
  });

  it("[7.5] emailed replies require a sender, escape HTML, and roll back when delivery is refused", async () => {
    const { tenantId, reviewId, capture, requests, replyCount } =
      await replyWorld("reply-email.example.com");
    const noSender = createReplyService({ pool: w.pool, clock: w.clock });
    await expect(
      noSender.postReply(
        tenantId,
        reviewId,
        {
          body: "Sent you a note.",
          shownOnSite: false,
          emailed: true,
          recipientEmail: "a@example.com",
        },
        moderator,
      ),
    ).rejects.toMatchObject({ code: "invalid_command", detail: { reason: "sender_unconfigured" } });
    expect(await replyCount()).toBe(0);

    const replies = createReplyService({ pool: w.pool, clock: w.clock, sender: requests.sender });
    await replies.postReply(
      tenantId,
      reviewId,
      {
        body: `Please don't worry: su<b>e</b> & <script>x</script> "quoted"`,
        shownOnSite: false,
        emailed: true,
        recipientEmail: "sam@example.com",
      },
      moderator,
    );
    expect(capture.htmls[0]).toBe(
      `<p>Please don&#39;t worry: su&lt;b&gt;e&lt;/b&gt; &amp; &lt;script&gt;x&lt;/script&gt; &quot;quoted&quot;</p>`,
    );
    expect(escapeReplyHtml(`<>&"'`)).toBe("&lt;&gt;&amp;&quot;&#39;");

    // A suppressed recipient refuses delivery: the immutable reply must not be committed.
    await requests.sender.recordSuppression({
      workspaceId: tenantId,
      email: "bounced@example.com",
      reason: "hard_bounce",
      source: "test",
      occurredAt: w.clock.now().toISOString(),
    });
    const before = await replyCount();
    await expect(
      replies.postReply(
        tenantId,
        reviewId,
        {
          body: "We sent a replacement.",
          shownOnSite: false,
          emailed: true,
          recipientEmail: "bounced@example.com",
        },
        moderator,
      ),
    ).rejects.toMatchObject({ code: "invalid_command", detail: { reason: "reply_not_delivered" } });
    expect(await replyCount()).toBe(before);
    expect(capture.sent).toHaveLength(1);
  });

  it("refuses an emailed reply whose recipient is not one bare address", async () => {
    const { tenantId, reviewId, capture, requests, replies, replyCount } = await replyWorld(
      "reply-recipient.example.com",
    );
    await requests.sender.recordSuppression({
      workspaceId: tenantId,
      email: "bounced@example.com",
      reason: "hard_bounce",
      source: "test",
      occurredAt: w.clock.now().toISOString(),
    });
    for (const recipientEmail of [
      // A list would pass the suppression check, which hashes the whole string.
      "bounced@example.com,other@example.com",
      "bounced@example.com; other@example.com",
      "sam@example.com\r\nBcc: other@example.com",
      "sam@example.com other@example.com",
      " sam@example.com",
      "Sam <sam@example.com>",
      "sam@example",
      "sam.example.com",
    ]) {
      await expect(
        replies.postReply(
          tenantId,
          reviewId,
          { body: "We sent a replacement.", shownOnSite: false, emailed: true, recipientEmail },
          moderator,
        ),
      ).rejects.toMatchObject({
        code: "invalid_content",
        detail: { reason: "invalid_recipient_email" },
      });
    }
    expect(await replyCount()).toBe(0);
    expect(capture.sent).toHaveLength(0);
  });

  it("[7.7] editing a public reply enqueues public-change outbox jobs", async () => {
    const { tenantId, reviewId, replies } = await replyWorld("reply-edit-outbox.example.com");
    const reply = await replies.postReply(
      tenantId,
      reviewId,
      { body: "Thanks so much!", shownOnSite: true, emailed: false },
      moderator,
    );
    const openJobs = async () => (await w.core.outbox(tenantId, { open: true })).length;
    const before = await openJobs();
    await replies.editReply(tenantId, reply.id, "Thanks so much, enjoy!", moderator);
    const jobs = await w.core.outbox(tenantId, { open: true });
    expect(jobs.length - before).toBe(4);
    expect(
      jobs
        .slice(-4)
        .map((j) => j.kind)
        .toSorted(),
    ).toEqual(["purge_cdn", "revalidate_storefront", "rewrite_widget_metafield", "sync_rating"]);
  });

  it("[7.1] speaks standard MCP JSON-RPC 2.0 while keeping the legacy { tool, arguments } endpoint", async () => {
    const { id: tenantId } = await w.tenant("mcp-jsonrpc.example.com");
    const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
    const cro = createCheckoutCroService({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      tenantSecret: () => "mcp-rpc-cro-secret",
    });
    const requests = createRequestService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      senderHmacSecret: "mcp-rpc-sender-secret-32bytes!!!",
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
    const mcp = createReviewsMcpServer({ core: w.core, cro, requests, replies, importer });
    const http = createMcpHttpHandler({
      mcp,
      authenticate: async (req) => {
        const role = req.headers.get("x-test-auth");
        if (role === "lead") return { tenantId, actor: lead };
        if (role === "agent") return { tenantId, actor: agent };
        return null;
      },
    });
    const rpc = (as: "lead" | "agent", body: unknown) =>
      http(
        new Request("https://reviews.invalid/v1/mcp", {
          method: "POST",
          headers: { "content-type": "application/json", "x-test-auth": as },
          body: JSON.stringify(body),
        }),
      );

    const init = await rpc("agent", {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "t", version: "1" },
      },
    });
    expect(init.status).toBe(200);
    expect(await init.json()).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "archway-reviews", version: "0.1.0" },
      },
    });

    const initialized = await rpc("agent", { jsonrpc: "2.0", method: "notifications/initialized" });
    expect(initialized.status).toBe(202);
    expect(await initialized.text()).toBe("");

    const list = (await (
      await rpc("agent", { jsonrpc: "2.0", id: "l", method: "tools/list" })
    ).json()) as {
      id: string;
      result: { tools: { name: string; description: string; inputSchema: unknown }[] };
    };
    expect(list.id).toBe("l");
    expect(list.result.tools.map((t) => t.name)).toEqual(mcp.listTools().map((t) => t.name));
    expect(list.result.tools[0]!.inputSchema).toMatchObject({ type: "object" });

    // tools/call stays rating-blind on moderation reads.
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({ content: { title: "Meh", body: "Pages came loose", rating: 2 } }),
    );
    const call = (await (
      await rpc("agent", {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "reviews_moderation_queue", arguments: {} },
      })
    ).json()) as {
      id: number;
      result: { content: { type: string; text: string }[]; structuredContent: unknown };
    };
    expect(call.id).toBe(7);
    expect(call.result.content[0]!.type).toBe("text");
    expect(call.result.content[0]!.text).toContain(reviewId);
    expect(call.result.content[0]!.text).not.toContain('"rating"');
    expect(JSON.parse(call.result.content[0]!.text)).toEqual(call.result.structuredContent);

    // Person-only tools refuse agents with a JSON-RPC error, not a result.
    const refused = (await (
      await rpc("agent", {
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: {
          name: "reviews_reply_post",
          arguments: { reviewId, body: "Hi", shownOnSite: true, emailed: false },
        },
      })
    ).json()) as { id: number; error: { code: number; message: string } };
    expect(refused).toMatchObject({ id: 8, error: { code: -32001, message: "actor_not_allowed" } });

    // A ReviewError from the tool maps to a JSON-RPC error object.
    const badArgs = (await (
      await rpc("lead", {
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: { name: "reviews_moderation_item", arguments: {} },
      })
    ).json()) as { error: { code: number; message: string } };
    expect(badArgs.error).toMatchObject({ code: -32602, message: "invalid_command" });

    expect(
      await (await rpc("lead", { jsonrpc: "2.0", id: 10, method: "resources/list" })).json(),
    ).toMatchObject({ id: 10, error: { code: -32601 } });
    expect(
      await (
        await rpc("lead", {
          jsonrpc: "2.0",
          id: 11,
          method: "tools/call",
          params: { name: "no_such_tool" },
        })
      ).json(),
    ).toMatchObject({ id: 11, error: { code: -32602 } });

    // Legacy endpoint is unchanged.
    const legacy = await rpc("agent", { tool: "reviews_moderation_queue", arguments: {} });
    expect(legacy.status).toBe(200);
    expect(await legacy.json()).toMatchObject({ ok: true });
    const legacyRefused = await rpc("agent", {
      tool: "reviews_reply_post",
      arguments: { reviewId, body: "Hi", shownOnSite: true, emailed: false },
    });
    expect(legacyRefused.status).toBe(403);
  });
});
