import {
  ActiveDispatchInFlightError,
  CaptureMailProvider,
  type SendEmailResult,
} from "@archwayai/sender-port";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createAdminModerationHandler } from "../../src/api/admin-moderation.ts";
import { createMcpHttpHandler, createReviewsMcpServer } from "../../src/api/mcp.ts";
import { APP_VERSION } from "../../src/domain/app-version.ts";
import { emailHmac } from "../../src/domain/email.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { REVIEWS_PROFILE_SCHEMA_VERSION } from "../../src/domain/reviews-profile.ts";
import { createCheckoutCroService } from "../../src/service/checkout-cro.ts";
import { createCollectionService } from "../../src/service/collection.ts";
import { createImportService } from "../../src/service/importers.ts";
import { createCampaignsMailProvider } from "../../src/service/mail-providers.ts";
import { createReplyService, type ReplyService } from "../../src/service/replies.ts";
import { createRequestService } from "../../src/service/requests.ts";
import { escapeReplyHtml } from "../../src/service/replies.ts";
import { createReviewCore } from "../../src/service/review-core.ts";
import {
  createPgSendIdempotencyStore,
  keepAcceptedSends,
} from "../../src/service/sender-stores.ts";
import { reviewsAppPool } from "../support/db.ts";
import {
  agent,
  createWorld,
  enableMetafieldSync,
  lead,
  moderator,
  reviewInput,
  type World,
} from "../support/world.ts";

const emailedReply = (recipientEmail: string) => ({
  body: "We sent a replacement.",
  shownOnSite: false,
  emailed: true,
  recipientEmail,
});

const order = (orderId: string, customerId: string | null, email: string) => ({
  orderId,
  customerId,
  email,
  hasMarketingConsent: true,
  isTestOrder: false,
  items: [{ lineItemId: `li-${orderId}`, productId: "prod-1", title: "Mug", imageUrl: null }],
});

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
      keyring,
      senderHmacSecret: "reply-sender-secret-32bytes!!!!!",
    });

    const { reviewId } = await w.core.submitReview(tenantId, reviewInput());
    await w.decide(tenantId, reviewId, { action: "publish" }, lead, "pub-rep-1");

    await expect(
      replies.postReply(
        tenantId,
        reviewId,
        { body: "Thanks!", shownOnSite: true, emailed: false },
        agent,
      ),
    ).rejects.toMatchObject({ code: "actor_not_allowed" });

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

  class HtmlCaptureMailProvider extends CaptureMailProvider {
    readonly htmls: string[] = [];
    override async sendRaw(payload: Parameters<CaptureMailProvider["sendRaw"]>[0]) {
      this.htmls.push(payload.html);
      return super.sendRaw(payload);
    }
  }

  async function replyWorld(shop: string, host: "shopify" | "commerce" = "shopify") {
    const { id: tenantId } = await w.core.createTenant({ host, shopKey: shop });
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
    const replies = createReplyService({
      pool: w.pool,
      clock: w.clock,
      sender: requests.sender,
      keyring,
      senderHmacSecret: "reply-sender-secret-32bytes!!!!!",
    });
    const { reviewId } = await w.core.submitReview(tenantId, reviewInput());
    const decision = await w.decide(tenantId, reviewId, { action: "publish" }, lead, `pub-${shop}`);
    const expectedSource = { revision: 1, decisionId: decision.id };
    const replyCount = async () =>
      Number(
        (
          await w.pool.query<{ n: string }>(
            "select count(*)::text as n from reply where tenant_id = $1",
            [tenantId],
          )
        ).rows[0]!.n,
      );
    return { tenantId, reviewId, capture, requests, replies, replyCount, keyring, expectedSource };
  }

  async function checkedReplyWorld(host: "shopify" | "commerce") {
    const t = await replyWorld(randomUUID() + ".example.org", host);
    const handler = createAdminModerationHandler({
      clock: w.clock,
      core: w.core,
      requests: t.requests,
      replies: t.replies,
      authenticate: async () => ({ tenantId: t.tenantId, actor: moderator }),
    });
    const post = (body: unknown) =>
      handler(
        new Request(`https://reviews.example.org/v1/admin/reviews/${t.reviewId}/replies`, {
          method: "POST",
          body: JSON.stringify(body),
        }),
      );
    const effects = async () => {
      const { rows } = await w.pool.query<{ replies: number; commands: number; events: number }>(
        `select (select count(*)::int from reply where review_id=$1) as replies,
                  (select count(*)::int from reply_command where review_id=$1) as commands,
                  (select count(*)::int from outbox where review_id=$1) as events`,
        [t.reviewId],
      );
      return { ...rows[0]!, sends: t.capture.sent.length };
    };
    const input = {
      ...emailedReply("sam@example.com"),
      shownOnSite: true,
      commandId: randomUUID(),
      expectedSource: t.expectedSource,
    };
    return { ...t, post, effects, input };
  }

  describe("posting a reply against the checked review", () => {
    const destinations = [
      [true, false],
      [false, true],
      [true, true],
    ] as const;

    it("refuses malformed source and missing retry identity before any effect", async () => {
      const t = await checkedReplyWorld("commerce");
      const before = await t.effects();
      const { decisionId } = t.expectedSource;
      for (const expectedSource of [
        null,
        [],
        { decisionId },
        { revision: 0, decisionId },
        { revision: 1, decisionId: "bad" },
        { ...t.expectedSource, extra: true },
      ]) {
        const result = await t.post({ ...t.input, expectedSource });
        expect(result.status).toBe(400);
        expect(await result.json()).toMatchObject({ error: "invalid_command" });
      }
      expect((await t.post({ ...t.input, commandId: undefined })).status).toBe(400);
      const wrongRevision = await t.post({
        ...t.input,
        expectedSource: { decisionId, revision: 2 },
      });
      expect(wrongRevision.status).toBe(409);
      expect(await wrongRevision.json()).toEqual({ error: "stale_revision" });
      await expect(
        t.replies.postReply(
          t.tenantId,
          t.reviewId,
          {
            ...t.input,
            expectedSource: { revision: 1.2, decisionId },
          },
          moderator,
        ),
      ).rejects.toMatchObject({ code: "invalid_command" });
      expect(await t.effects()).toEqual(before);
    });

    it.each(["shopify", "commerce"] as const)(
      "checks the current %s source before recovering a stored Studio reply",
      async (host) => {
        const t = await checkedReplyWorld(host);
        const input = { ...t.input, replyId: randomUUID(), shownOnSite: false };
        expect((await t.post(input)).status).toBe(201);
        const before = await t.effects();
        const stale = await t.post({
          ...input,
          shownOnSite: true,
          expectedSource: { ...t.expectedSource, revision: t.expectedSource.revision + 1 },
        });
        expect(stale.status).toBe(409);
        expect(await stale.json()).toEqual({ error: "stale_revision" });
        expect(await t.effects()).toEqual(before);
      },
    );

    it.each(["shopify", "commerce"] as const)(
      "withholds all %s destinations after publication or redecision and refuses private evidence",
      async (host) => {
        for (const change of ["edit", "unrelated", "personal_info"] as const) {
          const t = await checkedReplyWorld(host);
          if (change === "edit") {
            await w.core.submitRevision(t.tenantId, t.reviewId, {
              rating: 2,
              body: "My mug broke.",
            });
            await w.decide(t.tenantId, t.reviewId, { action: "publish" }, lead, "revised");
          } else {
            const decision = await w.decide(
              t.tenantId,
              t.reviewId,
              {
                action: "unpublish",
                reason: change,
                evidence: { kind: "span", quote: "tea" },
              },
              lead,
              "changed",
            );
            if (change === "personal_info")
              t.input.expectedSource = { revision: 1, decisionId: decision.id };
          }
          const before = await t.effects();
          for (const [shownOnSite, emailed] of destinations) {
            const result = await t.post({ ...t.input, shownOnSite, emailed });
            if (change === "personal_info") {
              expect(result.status).toBe(422);
              expect(await result.json()).toMatchObject({
                detail: { reason: "personal_info_redacted" },
              });
            } else {
              expect(result.status).toBe(409);
              expect(await result.json()).toEqual({ error: "stale_revision" });
            }
          }
          expect(await t.effects()).toEqual(before);
        }
      },
    );

    it.each(["shopify", "commerce"] as const)(
      "allows one checked %s send per command against the decided version despite a pending edit",
      async (host) => {
        const t = await checkedReplyWorld(host);
        await w.core.submitRevision(t.tenantId, t.reviewId, {
          rating: 1,
          body: "Awaiting moderation.",
        });
        for (const [shownOnSite, emailed] of destinations) {
          const input = { ...t.input, commandId: randomUUID(), shownOnSite, emailed };
          const first = await t.post(input);
          expect(first.status).toBe(201);
          expect(await first.json()).toMatchObject({ shownOnSite, emailed });
          const before = await t.effects();
          expect((await t.post(input)).status).toBe(409);
          expect(await t.effects()).toEqual(before);
        }
        expect(await t.effects()).toMatchObject({ replies: 3, commands: 3, sends: 2 });
      },
    );

    it("keeps an accepted email private after a mid-send change without sending again", async () => {
      const t = await checkedReplyWorld("shopify");
      let events = -1;
      const replies = createReplyService({
        pool: w.pool,
        clock: w.clock,
        keyring: t.keyring,
        senderHmacSecret: "reply-sender-secret-32bytes!!!!!",
        sender: {
          async send(input) {
            const accepted = await t.requests.sender.send(input);
            await w.core.submitRevision(t.tenantId, t.reviewId, { rating: 5, body: "It arrived." });
            await w.decide(t.tenantId, t.reviewId, { action: "publish" }, lead, "revised");
            events = (await t.effects()).events;
            return accepted;
          },
        },
      });
      const post = () => replies.postReply(t.tenantId, t.reviewId, t.input, moderator);
      await expect(post()).resolves.toMatchObject({
        emailed: true,
        shownOnSite: false,
        notice: expect.stringContaining("do not send it again"),
      });
      await expect(post()).rejects.toMatchObject({ code: "stale_revision" });
      expect(await t.effects()).toEqual({ replies: 1, commands: 1, sends: 1, events });
      expect(await replies.listReplies(t.tenantId, t.reviewId)).toMatchObject([
        { shownOnSite: false },
      ]);
    });
  });

  it("[7.2] locks the owning review so a reply racing an erasure is refused", async () => {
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
    const { tenantId, reviewId, capture, requests, replyCount, keyring } =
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

    const replies = createReplyService({
      pool: w.pool,
      clock: w.clock,
      sender: requests.sender,
      keyring,
      senderHmacSecret: "reply-sender-secret-32bytes!!!!!",
    });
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

    await requests.sender.recordSuppression({
      workspaceId: tenantId,
      email: "bounced@example.com",
      reason: "hard_bounce",
      source: "test",
      occurredAt: w.clock.now().toISOString(),
    });
    const bouncedReview = (
      await w.core.submitReview(
        tenantId,
        reviewInput({
          author: { customerId: "cust-2", displayName: "Bo", email: "bounced@example.com" },
          order: { orderId: "order-2", lineItemId: "li-2" },
        }),
      )
    ).reviewId;
    const before = await replyCount();
    await expect(
      replies.postReply(
        tenantId,
        bouncedReview,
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
    await enableMetafieldSync(w.pool, tenantId, w.clock.now());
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
        serverInfo: { name: "archway-reviews", version: APP_VERSION },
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

    const legacy = await rpc("agent", { tool: "reviews_moderation_queue", arguments: {} });
    expect(legacy.status).toBe(200);
    expect(await legacy.json()).toMatchObject({ ok: true });
    const legacyRefused = await rpc("agent", {
      tool: "reviews_reply_post",
      arguments: { reviewId, body: "Hi", shownOnSite: true, emailed: false },
    });
    expect(legacyRefused.status).toBe(403);
    const draft = {
      reviewId,
      body: "Thanks!",
      shownOnSite: false,
      emailed: false,
      commandId: randomUUID(),
    };
    const post = () => rpc("lead", { tool: "reviews_reply_post", arguments: draft });
    expect((await post()).status).toBe(200);
    expect((await post()).status).toBe(409);
  });

  it.runIf(process.env.REVIEWS_REPLY_BENCH === "1")(
    "measures repeated reply claims under RLS",
    async () => {
      const { tenantId, reviewId, replyCount, expectedSource } =
        await replyWorld("claim-cost.example.com");
      const pool = await reviewsAppPool(w.pool);
      const replies = createReplyService({ pool, clock: w.clock });
      const times = {
        legacy: [] as number[],
        claimed: [] as number[],
        replay: [] as number[],
        sourceChecked: [] as number[],
      };
      const cpu = process.cpuUsage();
      try {
        const base = { body: "Thank you.", shownOnSite: false, emailed: false };
        for (let i = -5; i < 125; i++) {
          const commandId = randomUUID();
          const checked = { ...base, commandId: randomUUID(), expectedSource };
          const paths =
            i % 2
              ? (["legacy", "claimed", "sourceChecked", "replay"] as const)
              : (["sourceChecked", "claimed", "legacy", "replay"] as const);
          for (const path of paths) {
            const start = performance.now();
            const pending = replies.postReply(
              tenantId,
              reviewId,
              path === "legacy"
                ? base
                : path === "sourceChecked"
                  ? checked
                  : { ...base, commandId },
              moderator,
            );
            const result = await pending.catch((error: unknown) => error);
            if (i >= 0) times[path].push(performance.now() - start);
            if (path === "replay") expect(result).toMatchObject({ code: "command_conflict" });
            else expect(result).toMatchObject({ reviewId });
          }
        }
        expect(await replyCount()).toBe(390);
        const usage = process.cpuUsage(cpu);
        for (const [path, values] of Object.entries(times)) {
          const sorted = values.toSorted((a, b) => a - b);
          console.info(
            JSON.stringify({
              path,
              n: values.length,
              p50: sorted[62],
              p95: sorted[118],
              p99: sorted[123],
              combinedNodeCpuMs: (usage.user + usage.system) / 1000,
              peakKiB: process.resourceUsage().maxRSS,
            }),
          );
        }
      } finally {
        await pool.end();
      }
    },
    120000,
  );

  it.runIf(process.env.REVIEWS_RECEIPT_BENCH === "1")(
    "measures accepted replies and history reload under the application role",
    async () => {
      const { tenantId, reviewId, keyring } = await replyWorld("receipt-bench.example.com");
      const pool = await reviewsAppPool(w.pool);
      const senderHmacSecret = "reply-sender-secret-32bytes!!!!!";
      const core = createReviewCore({ pool, clock: w.clock, keyring });
      const mailProvider = new HtmlCaptureMailProvider();
      const { sender } = createRequestService({
        pool,
        clock: w.clock,
        keyring,
        core,
        senderHmacSecret,
        appBaseUrl: "https://reviews.example.com",
        mailProvider,
      });
      const replies = createReplyService({
        pool,
        clock: w.clock,
        keyring,
        senderHmacSecret,
        sender,
      });
      const samples = { post: [] as number[], history: [] as number[], replay: [] as number[] };
      try {
        const cpu = process.cpuUsage();
        for (let i = 0; i < 106; i++) {
          const input = { ...emailedReply("sam@example.com"), commandId: randomUUID() };
          const post = () => replies.postReply(tenantId, reviewId, input, moderator);
          const start = performance.now();
          const posted = await post();
          const read = performance.now();
          const page = await core.listReviewReplies(tenantId, reviewId, { limit: 20, offset: 0 });
          const replay = performance.now();
          const outcome = await post().catch((error: unknown) => error);
          const end = performance.now();
          expect(outcome).toMatchObject({ code: "command_conflict" });
          expect(posted.shownOnSite).toBe(false);
          expect(page.total).toBe(i + 1);
          expect(page.items.every((reply) => reply.emailStatus === "accepted")).toBe(true);
          if (i >= 5) {
            samples.post.push(read - start);
            samples.history.push(replay - read);
            samples.replay.push(end - replay);
          }
        }
        expect(mailProvider.htmls).toHaveLength(106);
        const usage = process.cpuUsage(cpu);
        console.info(
          JSON.stringify({
            phase: "reply-email",
            samples,
            accepted: mailProvider.htmls.length,
            nodeCpuMs: (usage.user + usage.system) / 1000,
            peakKiB: process.resourceUsage().maxRSS,
          }),
        );
      } finally {
        await pool.end();
      }
    },
    120000,
  );

  describe("emailed reply hardening", () => {
    it.each(["unmapped", "suppressed"] as const)(
      "does not leave a pending receipt for a %s Campaigns request",
      async (reason) => {
        const { tenantId, reviewId, keyring } = await replyWorld(reason + "-email.example.com");
        const senderHmacSecret = "reply-sender-secret-32bytes!!!!!";
        const pool = await reviewsAppPool(w.pool);
        try {
          const provider = createCampaignsMailProvider({
            baseUrl: "https://campaigns.example.com",
            adminKey: randomUUID(),
            stream: "support",
            workspaceIdsByTenant:
              reason === "unmapped" ? new Map() : new Map([[tenantId, randomUUID()]]),
            fetch: async () => Response.json({ ok: false, status: "suppressed" }),
          });
          const { sender } = createRequestService({
            pool,
            clock: w.clock,
            keyring,
            core: w.core,
            senderHmacSecret,
            appBaseUrl: "https://reviews.example.com",
            transactionalMailProvider: provider,
          });
          const replies = createReplyService({
            pool,
            clock: w.clock,
            keyring,
            senderHmacSecret,
            sender,
          });
          await expect(
            replies.postReply(tenantId, reviewId, emailedReply("sam@example.com"), moderator),
          ).rejects.toThrow(/Campaigns/);
          const review = await w.core.decidedReview(tenantId, reviewId);
          expect(review.replyCount).toBe(0);
          expect(review).not.toHaveProperty("unconfirmedEmail");
          expect(
            (
              await w.pool.query("select email_status from reply_command where tenant_id=$1", [
                tenantId,
              ])
            ).rows,
          ).toEqual([{ email_status: "refused" }]);
        } finally {
          await pool.end();
        }
      },
    );

    it("observes the original local delivery without re-entering the sender", async () => {
      const { tenantId, reviewId, keyring } = await replyWorld("retry-observe.example.com");
      const pool = await reviewsAppPool(w.pool, 1);
      const input = { ...emailedReply("sam@example.com"), replyId: randomUUID() };
      const senderHmacSecret = "reply-sender-secret-32bytes!!!!!";
      let repeat: ReturnType<ReplyService["postReply"]> | undefined;
      const { sender } = createRequestService({
        pool,
        clock: w.clock,
        keyring,
        core: w.core,
        senderHmacSecret,
        appBaseUrl: "https://reviews.example.com",
        transactionalMailProvider: {
          provider: "capture",
          async sendRaw() {
            const read = once(pool, "release");
            repeat = replies.postReply(tenantId, reviewId, input, moderator);
            await read;
            return { providerMessageId: "original" };
          },
        },
      });
      const replies = createReplyService({
        pool,
        clock: w.clock,
        keyring,
        senderHmacSecret,
        sender,
      });
      const calls = vi.spyOn(sender, "send");
      try {
        const first = await replies.postReply(tenantId, reviewId, input, moderator);
        expect(await repeat).toEqual(first);
        expect(first).not.toHaveProperty("emailUnconfirmed");
        expect(calls).toHaveBeenCalledOnce();
      } finally {
        await pool.end();
      }
    });

    it("never redispatches or restores a receipt removed after another replica read it", async () => {
      const { tenantId, reviewId, keyring } = await replyWorld("retry-redact.example.com");
      const primary = await reviewsAppPool(w.pool);
      const replica = await reviewsAppPool(w.pool, 1);
      const settings = {
        clock: w.clock,
        keyring,
        core: w.core,
        senderHmacSecret: "reply-sender-secret-32bytes!!!!!",
        appBaseUrl: "https://reviews.example.com",
      };
      const input = {
        ...emailedReply("sam@example.com"),
        replyId: randomUUID(),
        shownOnSite: true,
      };
      const captured = new CaptureMailProvider();
      const retryRequests = createRequestService({
        ...settings,
        pool: replica,
        mailProvider: captured,
      });
      const retrySend = vi.spyOn(retryRequests.sender, "send");
      const retry = createReplyService({
        ...settings,
        pool: replica,
        sender: retryRequests.sender,
      });
      let repeated: Awaited<ReturnType<ReplyService["postReply"]>> | undefined;
      const sends = keepAcceptedSends(createPgSendIdempotencyStore(primary, w.clock));
      const requests = createRequestService({
        ...settings,
        pool: primary,
        idempotencyStore: sends.store,
        transactionalMailProvider: {
          provider: "capture",
          async sendRaw() {
            repeated = await retry.postReply(tenantId, reviewId, input, moderator);
            return { providerMessageId: "original" };
          },
        },
      });
      // The legacy suppression and deletion commit before the sender tombstone is recorded.
      const failure = new Error("synthetic interruption before the sender suppression");
      const suppression = vi
        .spyOn(requests.sender, "recordSuppression")
        .mockRejectedValueOnce(failure);
      replica.once("connect", (client) => {
        const query = client.query.bind(client);
        let first = true;
        client.query = (async (sql: string, params?: unknown[]) => {
          const result = await query(sql, params);
          if (sql === "commit" && first) {
            first = false;
            await expect(
              requests.handleCustomerRedact(tenantId, "cust-1", input.recipientEmail),
            ).rejects.toBe(failure);
          }
          return result;
        }) as typeof client.query;
      });
      try {
        const replies = createReplyService({
          ...settings,
          pool: primary,
          sender: { send: (req) => sends.send(() => requests.sender.send(req)) },
        });
        const original = await replies.postReply(tenantId, reviewId, input, moderator);
        expect(suppression).toHaveBeenCalledOnce();
        expect.soft(original).toMatchObject({ emailUnconfirmed: true, shownOnSite: false });
        expect.soft(captured.sent).toHaveLength(0);
        expect.soft(retrySend).not.toHaveBeenCalled();
        expect.soft(repeated).toMatchObject({ emailUnconfirmed: true, shownOnSite: false });
        expect((await w.core.listReviewReplies(tenantId, reviewId)).items).toMatchObject([
          { id: input.replyId, shownOnSite: false, emailStatus: "unconfirmed" },
        ]);
        const ledger = await w.pool.query(
          "select 1 from mail_send_idempotency where tenant_id=$1",
          [tenantId],
        );
        expect(ledger.rows).toEqual([]);
      } finally {
        await replica.end();
        await primary.end();
      }
    });

    for (const phase of ["before claim", "inside transport"] as const) {
      it(`keeps the sender ledger erased when removal completes ${phase}`, async () => {
        const { tenantId, reviewId, keyring } = await replyWorld(randomUUID() + ".example.com");
        const erase = async () => {
          await w.core.eraseReview(tenantId, reviewId);
          const jobs = await w.core.outbox(tenantId, { open: true });
          await w.core.markOutboxDone(
            tenantId,
            jobs.map((job) => job.id),
          );
          await w.core.finalizeErasure(tenantId, reviewId);
        };
        let calls = 0;
        const pool = await reviewsAppPool(w.pool);
        const senderHmacSecret = "reply-sender-secret-32bytes!!!!!";
        try {
          const requests = createRequestService({
            pool,
            clock: w.clock,
            keyring,
            core: w.core,
            senderHmacSecret,
            appBaseUrl: "https://reviews.example.com",
            transactionalMailProvider: {
              provider: "capture",
              async sendRaw() {
                calls++;
                if (phase === "inside transport") await erase();
                return { providerMessageId: "capture" };
              },
            },
          });
          const replies = createReplyService({
            pool,
            clock: w.clock,
            keyring,
            senderHmacSecret,
            sender: {
              async send(req) {
                if (phase === "before claim") await erase();
                return requests.sender.send(req);
              },
            },
          });
          const post = replies.postReply(
            tenantId,
            reviewId,
            { ...emailedReply("sam@example.com"), shownOnSite: true },
            moderator,
          );
          if (phase === "inside transport") {
            await expect(post).resolves.toMatchObject({
              shownOnSite: false,
              notice: expect.stringMatching(/do not send/i),
            });
          } else {
            await expect(post).rejects.toMatchObject({ code: "not_found" });
          }
          expect(calls).toBe(phase === "inside transport" ? 1 : 0);
          expect(
            (
              await w.pool.query(
                "select 1 from mail_send_idempotency where tenant_id=$1 union all select 1 from reply_command where tenant_id=$1 union all select 1 from reply where tenant_id=$1",
                [tenantId],
              )
            ).rows,
          ).toEqual([]);
        } finally {
          await pool.end();
        }
      });
    }

    it("preserves concurrent Campaigns queue and acceptance outcomes through the shared sender", async () => {
      const { tenantId, reviewId, keyring } = await replyWorld("queued.example.com");
      const senderHmacSecret = "reply-sender-secret-32bytes!!!!!";
      const pool = await reviewsAppPool(w.pool);
      try {
        const provider = createCampaignsMailProvider({
          baseUrl: "https://campaigns.example.com",
          adminKey: randomUUID(),
          stream: "support",
          workspaceIdsByTenant: new Map([[tenantId, randomUUID()]]),
          fetch: async (url, options) => {
            const { text } = (await new Request(url, options).json()) as { text: string };
            return Response.json({
              ok: true,
              status: text === "Processing." ? "queued" : "sent",
              delivery_id: randomUUID(),
            });
          },
        });
        const { sender } = createRequestService({
          pool,
          clock: w.clock,
          keyring,
          core: w.core,
          senderHmacSecret,
          appBaseUrl: "https://reviews.example.com",
          transactionalMailProvider: provider,
        });
        const replies = createReplyService({
          pool,
          clock: w.clock,
          keyring,
          senderHmacSecret,
          sender,
        });
        await Promise.all(
          ["Processing.", "Complete."].map((body) =>
            replies.postReply(
              tenantId,
              reviewId,
              { ...emailedReply("sam@example.com"), body },
              moderator,
            ),
          ),
        );
        const { items } = await w.core.listReviewReplies(tenantId, reviewId);
        expect(Object.fromEntries(items.map((r) => [r.body, r.emailStatus]))).toEqual({
          "Processing.": "queued",
          "Complete.": "accepted",
        });
      } finally {
        await pool.end();
      }
    });

    for (const host of ["shopify", "commerce"] as const) {
      it(`gates publication on a durable email result for ${host}`, async () => {
        const { tenantId, reviewId, keyring } = await replyWorld(
          `receipt-${host}.example.com`,
          host,
        );
        const pool = await reviewsAppPool(w.pool);
        const core = createReviewCore({ pool, clock: w.clock, keyring });
        const detail = () => core.decidedReview(tenantId, reviewId);
        const history = () => core.listReviewReplies(tenantId, reviewId);
        const current = async () => (await core.listDecidedReviews(tenantId)).items[0];
        const status = host === "shopify" ? "queued" : "sent";
        let calls = 0;
        const replies: ReplyService = createReplyService({
          pool,
          clock: w.clock,
          keyring,
          senderHmacSecret: "reply-sender-secret-32bytes!!!!!",
          sender: {
            async send(req) {
              calls++;
              const id = req.idempotencyKey.split(":")[1]!;
              await expect(replies.showReply(tenantId, id, moderator)).rejects.toMatchObject({
                code: "command_conflict",
                detail: { reason: "reply_email_unconfirmed" },
              });
              expect((await history()).items).toMatchObject([
                { id, shownOnSite: false, emailStatus: "unconfirmed" },
              ]);
              expect(await detail()).toMatchObject({ replyCount: 1, unconfirmedEmail: true });
              expect(await current()).toMatchObject({ unconfirmedEmail: true });
              return { ok: true, status, deliveryId: "capture", provider: "capture" } as never;
            },
          },
        });
        try {
          const input = {
            ...emailedReply("sam@example.com"),
            ...(host === "shopify" ? { commandId: randomUUID() } : {}),
          };
          const posted = await replies.postReply(tenantId, reviewId, input, moderator);
          expect(posted.shownOnSite).toBe(false);
          expect((await history()).items).toMatchObject([
            {
              id: posted.id,
              shownOnSite: false,
              emailStatus: status === "sent" ? "accepted" : status,
            },
          ]);
          expect(await detail()).not.toHaveProperty("unconfirmedEmail");
          expect(await current()).not.toHaveProperty("unconfirmedEmail");
          await expect(replies.showReply(tenantId, posted.id, moderator)).resolves.toMatchObject({
            shownOnSite: true,
          });
          expect(calls).toBe(1);
          expect(
            (
              await pool.query(
                "select has_column_privilege('reply_command','command_id','update') as identity, has_column_privilege('reply_command','email_status','update') as receipt",
              )
            ).rows,
          ).toEqual([{ identity: false, receipt: true }]);
        } finally {
          await pool.end();
        }
      });
    }

    it("keeps a queued reply private if recording acceptance fails and refuses a replay", async () => {
      const { tenantId, reviewId, keyring } = await replyWorld("receipt-fault.example.com");
      const pool = await reviewsAppPool(w.pool);
      const input = {
        ...emailedReply("sam@example.com"),
        commandId: randomUUID(),
        shownOnSite: true,
      };
      let calls = 0;
      const replies = createReplyService({
        pool,
        clock: w.clock,
        keyring,
        senderHmacSecret: "reply-sender-secret-32bytes!!!!!",
        sender: {
          async send() {
            calls++;
            return {
              ok: true,
              status: "queued",
              deliveryId: "capture",
              provider: "capture",
            } as never;
          },
        },
      });
      try {
        await w.pool.query(
          "alter table reply_command add constraint simulate_receipt_failure check (email_status <> 'queued') not valid",
        );
        const posted = await replies.postReply(tenantId, reviewId, input, moderator);
        expect(posted).toMatchObject({
          shownOnSite: false,
          notice: expect.stringMatching(/do not send/i),
        });
        expect((await w.core.listReviewReplies(tenantId, reviewId)).items).toMatchObject([
          { emailStatus: "unconfirmed", shownOnSite: false },
        ]);
        await expect(replies.showReply(tenantId, posted.id, lead)).rejects.toMatchObject({
          detail: { reason: "reply_email_unconfirmed" },
        });
        await expect(replies.postReply(tenantId, reviewId, input, moderator)).rejects.toMatchObject(
          { detail: { reason: "reply_already_attempted" } },
        );
        expect(calls).toBe(1);
      } finally {
        await w.pool.query(
          "alter table reply_command drop constraint if exists simulate_receipt_failure",
        );
        await pool.end();
      }
    });

    it("claims one command per store before dispatch and keeps the claim through an ambiguous failure", async () => {
      const { tenantId, reviewId, keyring, replyCount } = await replyWorld(
        "reply-attempt.example.com",
      );
      const other = await replyWorld("other-attempt.example.com");
      const pool = await reviewsAppPool(w.pool);
      const commandId = "8ef4bc6a-47a8-4773-a668-e52ec38a2991";
      const input = { ...emailedReply("sam@example.com"), commandId };
      let calls = 0;
      const replies = createReplyService({
        pool,
        clock: w.clock,
        keyring,
        senderHmacSecret: "reply-sender-secret-32bytes!!!!!",
        sender: {
          async send() {
            calls++;
            throw new Error("Unknown provider outcome");
          },
        },
      });
      const attempt = () => replies.postReply(tenantId, reviewId, input, moderator);
      try {
        await expect(
          replies.postReply(tenantId, reviewId, { ...input, commandId: " " }, moderator),
        ).rejects.toMatchObject({ code: "invalid_command" });
        await expect(
          replies.postReply(
            tenantId,
            reviewId,
            { ...input, recipientEmail: "other@example.org" },
            moderator,
          ),
        ).rejects.toMatchObject({ code: "invalid_content" });
        const settled = await Promise.allSettled([attempt(), attempt()]);
        expect(settled.every((r) => r.status === "rejected")).toBe(true);
        expect(calls).toBe(1);
        await expect(attempt()).rejects.toMatchObject({
          code: "command_conflict",
          detail: { reason: "reply_already_attempted" },
        });
        await expect(
          replies.postReply(
            tenantId,
            reviewId,
            { ...input, emailed: false, shownOnSite: true },
            lead,
          ),
        ).rejects.toMatchObject({ code: "command_conflict" });
        expect(calls).toBe(1);
        expect(await replyCount()).toBe(0);
        expect(await w.core.decidedReview(tenantId, reviewId)).toMatchObject({
          replyCount: 0,
          unconfirmedEmail: true,
        });
        expect(await w.core.decidedReview(other.tenantId, other.reviewId)).not.toHaveProperty(
          "unconfirmedEmail",
        );
        await expect(
          replies.postReply(
            other.tenantId,
            other.reviewId,
            { ...input, emailed: false, shownOnSite: true },
            lead,
          ),
        ).resolves.toMatchObject({ shownOnSite: true });
        const commands = async () =>
          (
            await w.pool.query("select tenant_id from reply_command where command_id=$1", [
              commandId,
            ])
          ).rows;
        expect(await commands()).toHaveLength(2);
        await w.core.eraseReview(tenantId, reviewId);
        const open = await w.core.outbox(tenantId, { open: true });
        await w.core.markOutboxDone(
          tenantId,
          open.map((job) => job.id),
        );
        await w.core.finalizeErasure(tenantId, reviewId);
        expect(await commands()).toEqual([{ tenant_id: other.tenantId }]);
      } finally {
        await pool.end();
      }
    });

    it("refuses to relay to an address that is neither the review author nor the order email", async () => {
      const { tenantId, reviewId, capture, replies, replyCount } =
        await replyWorld("reply-relay.example.com");
      await expect(
        replies.postReply(tenantId, reviewId, emailedReply("victim@example.org"), moderator),
      ).rejects.toMatchObject({
        code: "invalid_content",
        detail: { reason: "recipient_not_review_author" },
      });
      expect(await replyCount()).toBe(0);
      expect(capture.sent).toHaveLength(0);
    });

    it("allows the linked order's encrypted email when the review author hash is absent", async () => {
      const { tenantId, reviewId, capture, requests, replies } = await replyWorld(
        "reply-order-email.example.com",
      );
      await requests.recordOrderCreated(tenantId, {
        orderId: "order-1",
        customerId: "cust-1",
        email: "Buyer.Order@Example.com",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [],
      });
      await w.pool.query(
        "update review set author_email_hmac = null, author_email_key_id = null where id = $1",
        [reviewId],
      );
      await replies.postReply(
        tenantId,
        reviewId,
        emailedReply("buyer.order@example.com"),
        moderator,
      );
      expect(capture.sent).toHaveLength(1);
    });

    it("honours the legacy suppression table before sending", async () => {
      const { tenantId, reviewId, capture, keyring, replies, replyCount } = await replyWorld(
        "reply-legacy-suppression.example.com",
      );
      const hashed = emailHmac(keyring, tenantId, "sam@example.com");
      await w.pool.query(
        `insert into suppression (tenant_id, email_hmac, email_key_id, reason, at)
         values ($1, $2, $3, 'unsubscribe', $4)`,
        [tenantId, hashed.hmac, hashed.keyId, w.clock.now()],
      );
      await expect(
        replies.postReply(tenantId, reviewId, emailedReply("sam@example.com"), moderator),
      ).rejects.toMatchObject({
        code: "invalid_command",
        detail: { reason: "reply_not_delivered" },
      });
      expect(await replyCount()).toBe(0);
      expect(capture.sent).toHaveLength(0);
    });

    it("honours a customer-only legacy unsubscribe for the review author's email", async () => {
      const { tenantId, reviewId, capture, replies, replyCount } = await replyWorld(
        "reply-legacy-customer-author.example.com",
      );
      await w.pool.query(
        `insert into suppression (tenant_id, customer_id, reason, at)
         values ($1, 'cust-1', 'unsubscribe', $2)`,
        [tenantId, w.clock.now()],
      );
      await expect(
        replies.postReply(tenantId, reviewId, emailedReply("sam@example.com"), moderator),
      ).rejects.toMatchObject({
        code: "invalid_command",
        detail: { reason: "reply_not_delivered", status: "suppressed" },
      });
      expect(await replyCount()).toBe(0);
      expect(capture.sent).toHaveLength(0);
    });

    it("honours a customer-only legacy unsubscribe for the linked order's email", async () => {
      const { tenantId, reviewId, capture, requests, replies, replyCount } = await replyWorld(
        "reply-legacy-customer-order.example.com",
      );
      await requests.recordOrderCreated(tenantId, {
        orderId: "order-1",
        customerId: "cust-order-1",
        email: "buyer.order@example.com",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [],
      });
      await w.pool.query(
        "update review set author_email_hmac = null, author_email_key_id = null where id = $1",
        [reviewId],
      );
      await w.pool.query(
        `insert into suppression (tenant_id, customer_id, reason, at)
         values ($1, 'cust-order-1', 'unsubscribe', $2)`,
        [tenantId, w.clock.now()],
      );
      await expect(
        replies.postReply(tenantId, reviewId, emailedReply("buyer.order@example.com"), moderator),
      ).rejects.toMatchObject({
        code: "invalid_command",
        detail: { reason: "reply_not_delivered", status: "suppressed" },
      });
      expect(await replyCount()).toBe(0);
      expect(capture.sent).toHaveLength(0);
    });

    it("dispatches after the transaction commits, holding no review lock", async () => {
      const { tenantId, reviewId, keyring, replyCount } = await replyWorld(
        "reply-dispatch-outside.example.com",
      );
      let lockedDuringSend = true;
      let repliesVisibleDuringSend = 0;
      const sender = {
        async send() {
          const probe = await w.pool.connect();
          try {
            await probe.query("begin");
            await probe.query("set local lock_timeout = '300ms'");
            await probe.query("select 1 from review where id = $1 for update", [reviewId]);
            lockedDuringSend = false;
            repliesVisibleDuringSend = Number(
              (
                await probe.query<{ n: string }>(
                  "select count(*)::text as n from reply where review_id = $1",
                  [reviewId],
                )
              ).rows[0]!.n,
            );
          } finally {
            await probe.query("rollback").catch(() => {});
            probe.release();
          }
          return { ok: true, status: "sent", deliveryId: "d1", provider: "capture" } as never;
        },
      };
      const replies = createReplyService({
        pool: w.pool,
        clock: w.clock,
        sender,
        keyring,
        senderHmacSecret: "reply-sender-secret-32bytes!!!!!",
      });
      await replies.postReply(tenantId, reviewId, emailedReply("sam@example.com"), moderator);
      expect(lockedDuringSend).toBe(false);
      expect(repliesVisibleDuringSend).toBe(1);
      expect(await replyCount()).toBe(1);
    });

    it("keeps an emailed on-site reply off the storefront until the send is accepted", async () => {
      const { tenantId, reviewId, keyring } = await replyWorld("reply-show-after-send.example.com");
      const shownCount = async () =>
        Number(
          (
            await w.pool.query<{ n: string }>(
              "select count(*)::text as n from reply where review_id = $1 and shown_on_site",
              [reviewId],
            )
          ).rows[0]!.n,
        );
      let shownDuringSend = -1;
      const accepting = createReplyService({
        pool: w.pool,
        clock: w.clock,
        sender: {
          async send() {
            shownDuringSend = await shownCount();
            return { ok: true, status: "sent", deliveryId: "d1", provider: "capture" } as never;
          },
        },
        keyring,
        senderHmacSecret: "reply-sender-secret-32bytes!!!!!",
      });
      const posted = await accepting.postReply(
        tenantId,
        reviewId,
        { ...emailedReply("sam@example.com"), shownOnSite: true },
        moderator,
      );
      expect(shownDuringSend).toBe(0);
      expect(posted.shownOnSite).toBe(true);
      expect(await shownCount()).toBe(1);
    });

    for (const [name, lifecycleChange] of [
      ["an uninstall", ["now()"]],
      ["an uninstall and reinstall", ["now()", "null"]],
    ] as const) {
      it(`keeps an emailed on-site reply off the storefront when ${name} lands during the send`, async () => {
        const { tenantId, reviewId, keyring } = await replyWorld(
          `reply-lifecycle-${lifecycleChange.length}.example.com`,
        );
        const outboxCount = async () =>
          Number(
            (
              await w.pool.query<{ n: string }>(
                "select count(*)::text as n from outbox where review_id = $1",
                [reviewId],
              )
            ).rows[0]!.n,
          );
        const outboxBefore = await outboxCount();
        const replies = createReplyService({
          pool: w.pool,
          clock: w.clock,
          sender: {
            async send() {
              for (const uninstalledAt of lifecycleChange) {
                await w.pool.query(
                  `update tenant set uninstalled_at = ${uninstalledAt} where id = $1`,
                  [tenantId],
                );
              }
              return { ok: true, status: "sent", deliveryId: "d1", provider: "capture" } as never;
            },
          },
          keyring,
          senderHmacSecret: "reply-sender-secret-32bytes!!!!!",
        });
        // The email is out, so the call answers: a failed one would be sent again.
        await expect(
          replies.postReply(
            tenantId,
            reviewId,
            { ...emailedReply("sam@example.com"), shownOnSite: true },
            moderator,
          ),
        ).resolves.toMatchObject({
          emailed: true,
          shownOnSite: false,
          notice: expect.stringContaining("may not be on your site"),
        });
        const { rows } = await w.pool.query<{ emailed: boolean; shownOnSite: boolean }>(
          `select emailed, shown_on_site as "shownOnSite" from reply where review_id = $1`,
          [reviewId],
        );
        expect(rows).toEqual([{ emailed: true, shownOnSite: false }]);
        expect(await outboxCount()).toBe(outboxBefore);
      });
    }

    it("takes a refused reply off the site when it was shown while the email was on its way", async () => {
      const { tenantId, reviewId, keyring, replyCount } = await replyWorld(
        "reply-shown-then-refused.example.com",
      );
      const outboxCount = async () =>
        Number(
          (
            await w.pool.query<{ n: string }>(
              "select count(*)::text as n from outbox where review_id = $1",
              [reviewId],
            )
          ).rows[0]!.n,
        );
      let outboxWhileShown = -1;
      const replies: ReplyService = createReplyService({
        pool: w.pool,
        clock: w.clock,
        sender: {
          async send(req) {
            // Simulate an old writer during rollout. The new show endpoint refuses the attempt.
            await w.pool.query("update reply set shown_on_site=true where tenant_id=$1 and id=$2", [
              tenantId,
              req.idempotencyKey.split(":")[1],
            ]);
            outboxWhileShown = await outboxCount();
            return {
              ok: false,
              status: "rejected",
              deliveryId: "d1",
              provider: "capture",
            } as never;
          },
        },
        keyring,
        senderHmacSecret: "reply-sender-secret-32bytes!!!!!",
      });
      await expect(
        replies.postReply(tenantId, reviewId, emailedReply("sam@example.com"), moderator),
      ).rejects.toMatchObject({ detail: { reason: "reply_not_delivered" } });
      expect(await replyCount()).toBe(0);
      expect(await outboxCount()).toBeGreaterThan(outboxWhileShown);
    });

    it("withdraws a refused reply shown during the send while an import holds the review", async () => {
      const { tenantId, reviewId, keyring, replyCount } = await replyWorld(
        "reply-shown-refused-held.example.com",
      );
      const impatient = new pg.Pool({ ...w.pool.options, lock_timeout: 500, max: 2 });
      const importer = await w.pool.connect();
      const replies: ReplyService = createReplyService({
        pool: impatient,
        clock: w.clock,
        sender: {
          async send(req) {
            // Simulate an old writer during rollout. The new show endpoint refuses the attempt.
            await w.pool.query("update reply set shown_on_site=true where tenant_id=$1 and id=$2", [
              tenantId,
              req.idempotencyKey.split(":")[1],
            ]);
            await importer.query("begin");
            await importer.query("select 1 from review where id = $1 for update", [reviewId]);
            return {
              ok: false,
              status: "rejected",
              deliveryId: "d1",
              provider: "capture",
            } as never;
          },
        },
        keyring,
        senderHmacSecret: "reply-sender-secret-32bytes!!!!!",
      });
      try {
        await expect(
          replies.postReply(tenantId, reviewId, emailedReply("sam@example.com"), moderator),
        ).rejects.toMatchObject({ detail: { reason: "reply_not_delivered" } });
        expect(await replyCount()).toBe(0);
      } finally {
        await importer.query("rollback");
        importer.release();
        await impatient.end();
      }
    });

    it("lets only a lead use Show on site on a reply with flagged text", async () => {
      const { tenantId, reviewId, replies } = await replyWorld("reply-show-flagged.example.com");
      const reply = await replies.postReply(
        tenantId,
        reviewId,
        {
          ...emailedReply("sam@example.com"),
          body: "We will take legal action.",
          leadOverride: true,
        },
        lead,
      );
      await expect(replies.showReply(tenantId, reply.id, moderator)).rejects.toMatchObject({
        code: "invalid_content",
        detail: { reason: "reply_lint_blocked", hits: [{ rule: "legal_threat" }] },
      });
      await expect(replies.listReplies(tenantId, reviewId)).resolves.toMatchObject([
        { id: reply.id, shownOnSite: false },
      ]);
      await expect(replies.showReply(tenantId, reply.id, lead)).resolves.toMatchObject({
        shownOnSite: true,
      });
    });

    it("restores a hidden site-only reply", async () => {
      const { tenantId, reviewId, replies } = await replyWorld(
        "reply-restore-site-only.example.com",
      );
      const posted = await replies.postReply(
        tenantId,
        reviewId,
        { body: "Thanks for the feedback.", shownOnSite: true, emailed: false },
        moderator,
      );
      expect(posted.shownOnSite).toBe(true);
      await expect(replies.hideReply(tenantId, posted.id, moderator)).resolves.toMatchObject({
        shownOnSite: false,
      });
      await expect(replies.showReply(tenantId, posted.id, moderator)).resolves.toMatchObject({
        shownOnSite: true,
      });
      await expect(replies.listReplies(tenantId, reviewId)).resolves.toMatchObject([
        { id: posted.id, shownOnSite: true, emailed: false },
      ]);
    });

    it("withdraws the committed reply when the sender throws", async () => {
      const { tenantId, reviewId, keyring, replyCount } = await replyWorld(
        "reply-send-throws.example.com",
      );
      const replies = createReplyService({
        pool: w.pool,
        clock: w.clock,
        sender: { send: () => Promise.reject(new Error("provider down")) },
        keyring,
        senderHmacSecret: "reply-sender-secret-32bytes!!!!!",
      });
      await expect(
        replies.postReply(tenantId, reviewId, emailedReply("sam@example.com"), moderator),
      ).rejects.toThrow("provider down");
      expect(await replyCount()).toBe(0);
    });

    it("keeps the original reply and never calls a second sender before a dispatch record exists", async () => {
      const { tenantId, reviewId, keyring, replyCount } = await replyWorld(
        "reply-repeat-fails.example.com",
      );
      const input = { ...emailedReply("sam@example.com"), replyId: randomUUID() };
      const sent: SendEmailResult = {
        ok: true,
        deliveryId: "del-1",
        provider: "capture",
        status: "sent",
      };
      let repeat: Promise<unknown> | undefined;
      const replies: ReplyService = createReplyService({
        pool: w.pool,
        clock: w.clock,
        sender: {
          async send() {
            if (repeat) throw new Error("database gone");
            repeat = replies.postReply(tenantId, reviewId, input, moderator);
            await expect(repeat).resolves.toMatchObject({
              id: input.replyId,
              emailUnconfirmed: true,
              shownOnSite: false,
            });
            return sent;
          },
        },
        keyring,
        senderHmacSecret: "reply-sender-secret-32bytes!!!!!",
      });
      const reply = await replies.postReply(tenantId, reviewId, input, moderator);
      expect(reply.id).toBe(input.replyId);
      expect(await replyCount()).toBe(1);
    });

    it("keeps the reply when another call is already sending its email", async () => {
      const { tenantId, reviewId, keyring, replyCount } = await replyWorld(
        "reply-send-taken.example.com",
      );
      const replies = createReplyService({
        pool: w.pool,
        clock: w.clock,
        sender: { send: () => Promise.reject(new ActiveDispatchInFlightError("reply")) },
        keyring,
        senderHmacSecret: "reply-sender-secret-32bytes!!!!!",
      });
      await expect(
        replies.postReply(tenantId, reviewId, emailedReply("sam@example.com"), moderator),
      ).resolves.toMatchObject({ emailed: true, emailUnconfirmed: true });
      expect(await replyCount()).toBe(1);
    });

    it("refuses to edit a reply once the tenant is uninstalled", async () => {
      const { tenantId, reviewId, replies } = await replyWorld("reply-edit-inactive.example.com");
      const reply = await replies.postReply(
        tenantId,
        reviewId,
        { body: "Thanks so much!", shownOnSite: true, emailed: false },
        moderator,
      );
      await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [
        tenantId,
        w.clock.now(),
      ]);
      await expect(
        replies.editReply(tenantId, reply.id, "Thanks, edited!", moderator),
      ).rejects.toMatchObject({
        code: "illegal_transition",
        detail: { reason: "tenant_inactive" },
      });
    });
  });

  describe("emailed replies as reviews_app when the author email matches the linked order", () => {
    let app: pg.Pool;
    beforeAll(async () => {
      app = await reviewsAppPool(w.pool);
    });
    afterAll(() => app.end());

    async function appWorld(shop: string) {
      const { id: tenantId } = await w.tenant(shop);
      const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
      const core = createReviewCore({ pool: app, clock: w.clock, keyring });
      const capture = new CaptureMailProvider();
      const senderHmacSecret = "reply-sender-secret-32bytes!!!!!";
      const requests = createRequestService({
        pool: app,
        clock: w.clock,
        keyring,
        core,
        mailProvider: capture,
        senderHmacSecret,
        appBaseUrl: "https://reviews.example.com",
      });
      const replies = createReplyService({
        pool: app,
        clock: w.clock,
        sender: requests.sender,
        keyring,
        senderHmacSecret,
      });
      const counts = async () => ({
        sent: capture.sent.length,
        replies: (
          await w.pool.query<{ n: number }>(
            "select count(*)::int as n from reply where tenant_id = $1",
            [tenantId],
          )
        ).rows[0]!.n,
      });
      const authorCustomerId = async (reviewId: string) =>
        (
          await w.pool.query<{ id: string | null }>(
            "select author_customer_id as id from review where id = $1",
            [reviewId],
          )
        ).rows[0]!.id;
      return { tenantId, keyring, core, requests, replies, counts, authorCustomerId };
    }

    it("honours a consent withdrawal by the customer later linked to a guest collection-form order", async () => {
      const { tenantId, keyring, core, requests, replies, counts, authorCustomerId } =
        await appWorld("reply-guest-consent.example.com");
      await requests.recordOrderCreated(tenantId, order("guest-1", null, "guest@example.com"));
      await requests.handleFulfillmentDelivered(tenantId, "guest-1");
      const collection = createCollectionService({ pool: app, clock: w.clock, keyring, core });
      const { reviewId } = await collection.submitByToken(
        requests.mintLinkForOrder(tenantId, "guest-1")!,
        { productId: "prod-1", rating: 5, body: "Lovely mug" },
      );
      expect(await authorCustomerId(reviewId)).toBeNull();
      await requests.recordOrderCreated(
        tenantId,
        order("guest-1", "cust-guest", "guest@example.com"),
      );

      await replies.postReply(tenantId, reviewId, emailedReply("guest@example.com"), moderator);
      expect(await counts()).toEqual({ sent: 1, replies: 1 });

      await requests.handleCustomerConsentUpdate(tenantId, "cust-guest", false, null);
      await expect(
        replies.postReply(tenantId, reviewId, emailedReply("guest@example.com"), moderator),
      ).rejects.toMatchObject({
        code: "invalid_command",
        detail: { reason: "reply_not_delivered", status: "suppressed" },
      });
      expect(await counts()).toEqual({ sent: 1, replies: 1 });
    });

    it("honours a legacy customer-only unsubscribe for the order linked to an imported review", async () => {
      const { tenantId, keyring, core, requests, replies, counts, authorCustomerId } =
        await appWorld("reply-import-legacy.example.com");
      await requests.recordOrderCreated(tenantId, order("imp-1", "cust-imp", "buyer@example.com"));
      const importer = createImportService({
        pool: app,
        clock: w.clock,
        keyring,
        core,
        resolveProductId: () => "prod-1",
      });
      const report = await importer.importNormalizedRows(tenantId, {
        source: "import_okendo",
        fileHash: "reply-import-legacy",
        rows: [
          {
            source: "import_okendo",
            sourceId: null,
            subjectKind: "product",
            productId: "prod-1",
            productHandle: null,
            sku: null,
            title: null,
            body: "Imported review body",
            rating: 4,
            submittedAt: new Date("2026-12-01T10:00:00.000Z"),
            authorName: "Rae",
            authorEmail: "buyer@example.com",
            sourceStatus: "published",
            replyBody: null,
            replyDate: null,
            replyIsPublic: false,
            imageUrls: [],
            vendorVerifiedClaim: false,
            orderId: "imp-1",
          },
        ],
      });
      expect(report.counts.created).toBe(1);
      const { rows } = await w.pool.query<{ id: string }>(
        "select id from review where tenant_id = $1",
        [tenantId],
      );
      const reviewId = rows[0]!.id;
      expect(await authorCustomerId(reviewId)).toBeNull();

      await replies.postReply(tenantId, reviewId, emailedReply("buyer@example.com"), moderator);
      expect(await counts()).toEqual({ sent: 1, replies: 1 });

      await w.pool.query(
        `insert into suppression (tenant_id, customer_id, reason, at)
         values ($1, 'cust-imp', 'unsubscribe', $2)`,
        [tenantId, w.clock.now()],
      );
      await expect(
        replies.postReply(tenantId, reviewId, emailedReply("buyer@example.com"), moderator),
      ).rejects.toMatchObject({
        code: "invalid_command",
        detail: { reason: "reply_not_delivered", status: "suppressed" },
      });
      expect(await counts()).toEqual({ sent: 1, replies: 1 });
    });
  });
});
