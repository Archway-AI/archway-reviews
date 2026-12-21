import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createReviewsStudioHandler } from "../../apps/admin/src/studio/server.ts";
import { createAdminModerationHandler } from "../../src/api/admin-moderation.ts";
import { MAX_BODY_CHARS } from "../../src/domain/content.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { MAX_EVIDENCE_DISPLAY_CHARS, MAX_NOTE_CHARS } from "../../src/domain/reasons.ts";
import {
  createReviewCore,
  type AuditEntry,
  type DecidedReviewView,
  type ReviewCore,
} from "../../src/service/review-core.ts";
import {
  MAX_DECIDED_RESPONSE_BYTES,
  type DecidedReviewPage,
} from "../../src/store/decided-reviews.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, lead, moderator, reviewInput, type World } from "../support/world.ts";

const BFF_CAP = 2 * 1024 * 1024;
const MAX_REPLY_CHARS = 5000;
const bytes = (text: string) => Buffer.byteLength(text);
const noteRejection = (text: string) => ({
  action: "reject" as const,
  revision: 1,
  reason: "fake" as const,
  evidence: { kind: "note" as const, text },
});

describe("decided review pages through the Studio BFF", () => {
  let w: World;
  let appPool: pg.Pool;
  let appCore: ReviewCore;
  let n = 0;

  beforeAll(async () => {
    w = await createWorld();
    appPool = await reviewsAppPool(w.pool);
    appCore = createReviewCore({
      pool: appPool,
      clock: w.clock,
      keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
    });
  }, 120_000);
  afterAll(async () => {
    await appPool.end();
    await w.close();
  });

  async function submitted(tenantId: string, body: string): Promise<string> {
    n += 1;
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({
        subject: { kind: "product", productId: `p-${n}` },
        content: { title: "評".repeat(200), body, rating: 4 },
        author: { customerId: `c-${n}`, displayName: "評".repeat(100), email: `c${n}@example.com` },
        order: { orderId: `o-${n}`, lineItemId: `l-${n}` },
      }),
    );
    return reviewId;
  }

  async function publishedReview(tenantId: string, body: string): Promise<string> {
    const reviewId = await submitted(tenantId, body);
    await w.decide(tenantId, reviewId, { action: "publish" }, lead, `pub-${n}`);
    return reviewId;
  }

  async function rejectedWithNote(
    tenantId: string,
  ): Promise<{ reviewId: string; decisionId: string }> {
    const reviewId = await submitted(tenantId, "Same wording as other reviews today.");
    const decision = await w.decide(
      tenantId,
      reviewId,
      noteRejection("Near-identical text to other submissions."),
      lead,
      `rej-${n}`,
    );
    return { reviewId, decisionId: decision.id };
  }

  async function rewriteEvidence(decisionId: string, evidence: unknown): Promise<void> {
    const client = await w.pool.connect();
    try {
      await client.query("begin");
      await client.query("set local session_replication_role = replica");
      await client.query("update decision set evidence = $2 where id = $1", [
        decisionId,
        JSON.stringify(evidence),
      ]);
      await client.query("commit");
    } finally {
      client.release();
    }
  }

  const studio = (tenantId: string) => {
    const backend = createAdminModerationHandler({
      clock: w.clock,
      core: appCore,
      requests: {} as never,
      authenticate: async () => ({ tenantId, actor: moderator }),
    });
    const handler = createReviewsStudioHandler({
      env: { REVIEWS_API_URL: "https://api.example.test" },
      clientDir: "/nonexistent",
      fetchImpl: (input, init) => backend(new Request(input, init)),
    });
    return async (path: string, init?: RequestInit) => {
      const res = await handler(new Request(`https://studio.example.test/api${path}`, init));
      const text = await res.text();
      return { status: res.status, size: bytes(text), json: JSON.parse(text) as unknown };
    };
  };

  it("serves 10 reviews with 15 max-length multibyte replies each as counts, under the BFF cap", async () => {
    const tenantId = (await w.tenant("bff-replies.myshopify.com")).id;
    const reviewIds: string[] = [];
    for (let i = 0; i < 10; i++) reviewIds.push(await publishedReview(tenantId, `Review ${i}`));
    await w.pool.query(
      `insert into reply (tenant_id, review_id, shown_on_site, emailed, body, author_id, posted_at)
       select $1, r.id, true, false, $3, 'lead-1', now() + make_interval(secs => g)
       from unnest($2::uuid[]) as r(id), generate_series(1, 15) as g`,
      [tenantId, reviewIds, "評".repeat(MAX_REPLY_CHARS)],
    );
    const { rows } = await w.pool.query<{ total: string }>(
      "select sum(octet_length(body)) as total from reply where tenant_id = $1",
      [tenantId],
    );
    expect(Number(rows[0]?.total)).toBeGreaterThan(BFF_CAP);

    const get = studio(tenantId);
    const list = await get("/v1/admin/reviews?limit=10");
    expect(list.status).toBe(200);
    expect(list.size).toBeLessThan(BFF_CAP / 4);
    const page = list.json as DecidedReviewPage;
    expect(page.items).toHaveLength(10);
    for (const item of page.items) {
      expect(item.replyCount).toBe(15);
      expect(item).not.toHaveProperty("replies");
    }

    const single = await get(`/v1/admin/reviews/${reviewIds[0]}`);
    expect(single.status).toBe(200);
    expect(single.json).toMatchObject({ id: reviewIds[0], replyCount: 15 });
    expect(single.json).not.toHaveProperty("replies");
  }, 300_000);

  it("pages replies under the BFF cap, however large the bodies", async () => {
    const tenantId = (await w.tenant("bff-reply-pages.myshopify.com")).id;
    const reviewId = await publishedReview(tenantId, "Many replies");
    await w.pool.query(
      `insert into reply (tenant_id, review_id, shown_on_site, emailed, body, author_id, posted_at)
       select $1, $2, true, false, $3, 'lead-1', now() + make_interval(secs => g)
       from generate_series(1, 120) as g`,
      [tenantId, reviewId, "評".repeat(MAX_REPLY_CHARS)],
    );
    const get = studio(tenantId);
    const seen: string[] = [];
    for (let offset = 0; offset < 120; offset += 50) {
      const res = await get(`/v1/admin/reviews/${reviewId}/replies?limit=50&offset=${offset}`);
      expect(res.status).toBe(200);
      expect(res.size).toBeLessThanOrEqual(MAX_DECIDED_RESPONSE_BYTES);
      const page = res.json as { items: { id: string }[]; total: number; offset: number };
      expect(page).toMatchObject({ total: 120, offset });
      seen.push(...page.items.map((reply) => reply.id));
    }
    expect(new Set(seen).size).toBe(120);
    expect((await get(`/v1/admin/reviews/${reviewId}/replies?limit=51`)).status).toBe(400);

    await w.pool.query(`update reply set body = $3 where tenant_id = $1 and review_id = $2`, [
      tenantId,
      reviewId,
      "評".repeat(20_000),
    ]);
    const huge = await get(`/v1/admin/reviews/${reviewId}/replies?limit=50`);
    const hugePage = huge.json as { items: unknown[]; limit: number };
    expect(huge.status).toBe(200);
    expect(huge.size).toBeLessThanOrEqual(MAX_DECIDED_RESPONSE_BYTES);
    expect(hugePage.items.length).toBeLessThan(50);
    expect(hugePage.limit).toBe(hugePage.items.length);
  }, 300_000);

  it("cuts a decided list page at the byte budget and reports where the next page starts", async () => {
    const tenantId = (await w.tenant("bff-budget.myshopify.com")).id;
    const total = 60;
    for (let i = 0; i < total; i++)
      await publishedReview(tenantId, `${i}`.padEnd(MAX_BODY_CHARS, "評"));
    const get = studio(tenantId);

    const seen: string[] = [];
    let offset = 0;
    let truncated = 0;
    while (offset < total) {
      const res = await get(`/v1/admin/reviews?limit=100&offset=${offset}`);
      expect(res.status).toBe(200);
      expect(res.size).toBeLessThanOrEqual(MAX_DECIDED_RESPONSE_BYTES);
      expect(res.size).toBeLessThan(BFF_CAP);
      const page = res.json as DecidedReviewPage;
      expect(page).toMatchObject({ total, offset });
      expect(page.items.length).toBeGreaterThanOrEqual(1);
      if (page.items.length < 100 && offset + page.items.length < total) {
        expect(page.limit).toBe(page.items.length);
        truncated += 1;
      }
      seen.push(...page.items.map((item) => item.id));
      offset += page.items.length;
    }
    expect(truncated).toBeGreaterThanOrEqual(1);
    expect(new Set(seen).size).toBe(total);
  }, 300_000);

  it("refuses a decision note longer than the maximum with note_too_long", async () => {
    const tenantId = (await w.tenant("bff-note-cap.myshopify.com")).id;
    const reviewId = await submitted(tenantId, "Same wording as other reviews today.");
    const post = studio(tenantId);
    const decide = (text: string, commandId: string) =>
      post(`/v1/admin/moderation/items/${reviewId}/decide`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://studio.example.test" },
        body: JSON.stringify({ commandId, decision: noteRejection(text) }),
      });

    const refused = await decide("x".repeat(MAX_NOTE_CHARS + 1), "too-long");
    expect(refused.status).toBe(422);
    expect(refused.json).toEqual({ error: "note_too_long" });

    const accepted = await decide("x".repeat(MAX_NOTE_CHARS), "at-cap");
    expect(accepted.status).toBe(200);
  }, 120_000);

  it("serves a legacy 2.1M-character decision note under the budget on the detail and timeline", async () => {
    const tenantId = (await w.tenant("bff-legacy-note.myshopify.com")).id;
    const { reviewId, decisionId } = await rejectedWithNote(tenantId);
    await rewriteEvidence(decisionId, { kind: "note", text: `${"評".repeat(2_100_000 - 1)}😀` });
    const get = studio(tenantId);

    const single = await get(`/v1/admin/reviews/${reviewId}`);
    expect(single.status).toBe(200);
    expect(single.size).toBeLessThanOrEqual(MAX_DECIDED_RESPONSE_BYTES);
    const evidence = (single.json as DecidedReviewView).decision.evidence as {
      kind: string;
      text: string;
      truncated: boolean;
    };
    expect(evidence).toMatchObject({ kind: "note", truncated: true });
    expect(evidence.text).toBe("評".repeat(MAX_EVIDENCE_DISPLAY_CHARS));

    const timeline = await get(`/v1/admin/reviews/${reviewId}/timeline`);
    expect(timeline.status).toBe(200);
    expect(timeline.size).toBeLessThanOrEqual(MAX_DECIDED_RESPONSE_BYTES);
    const { entries } = timeline.json as { entries: AuditEntry[] };
    expect(entries.map((entry) => entry.kind)).toEqual(["revision", "decision"]);
    expect(entries[1]).toMatchObject({
      decision: { id: decisionId, evidence: { kind: "note", truncated: true } },
    });
  }, 120_000);

  it("serves a legacy 2.1M-character scalar string evidence under the budget on the detail and timeline", async () => {
    const tenantId = (await w.tenant("bff-legacy-scalar.myshopify.com")).id;
    const { reviewId, decisionId } = await rejectedWithNote(tenantId);
    await rewriteEvidence(decisionId, "評".repeat(2_100_000));
    const get = studio(tenantId);

    const single = await get(`/v1/admin/reviews/${reviewId}`);
    expect(single.status).toBe(200);
    expect(single.size).toBeLessThanOrEqual(MAX_DECIDED_RESPONSE_BYTES);
    expect((single.json as DecidedReviewView).decision.evidence).toEqual({
      kind: "note",
      text: "評".repeat(MAX_EVIDENCE_DISPLAY_CHARS),
      truncated: true,
    });

    const timeline = await get(`/v1/admin/reviews/${reviewId}/timeline`);
    expect(timeline.status).toBe(200);
    expect(timeline.size).toBeLessThanOrEqual(MAX_DECIDED_RESPONSE_BYTES);
    const { entries } = timeline.json as { entries: AuditEntry[] };
    expect(entries[1]).toMatchObject({
      decision: { id: decisionId, evidence: { kind: "note", truncated: true } },
    });
  }, 120_000);

  it("keeps the newest timeline entries within the budget when a review has very many decisions", async () => {
    const tenantId = (await w.tenant("bff-long-timeline.myshopify.com")).id;
    const { reviewId, decisionId } = await rejectedWithNote(tenantId);
    const evidence = { kind: "note", text: "\u0001".repeat(MAX_NOTE_CHARS) };
    await rewriteEvidence(decisionId, evidence);
    await w.pool.query(
      `insert into decision (tenant_id, review_id, revision_n, scope, action, reason_code, evidence,
         actor_kind, actor_id, actor_role, state_before, state_after, command_id, at)
       select tenant_id, review_id, revision_n, scope, action, reason_code, evidence,
         actor_kind, actor_id, actor_role, state_before, state_after,
         command_id || '-' || g, at + make_interval(secs => g)
       from decision, generate_series(1, 100) as g where id = $1`,
      [decisionId],
    );
    const { rows } = await w.pool.query<{ id: string }>(
      "select id from decision where review_id = $1 order by seq desc limit 1",
      [reviewId],
    );
    const get = studio(tenantId);

    const timeline = await get(`/v1/admin/reviews/${reviewId}/timeline`);
    expect(timeline.status).toBe(200);
    expect(timeline.size).toBeLessThanOrEqual(MAX_DECIDED_RESPONSE_BYTES);
    const { entries } = timeline.json as { entries: AuditEntry[] };
    expect(entries.length).toBeGreaterThan(1);
    expect(entries.length).toBeLessThan(102);
    const times = entries.map((entry) => Date.parse(entry.at as unknown as string));
    expect(times).toEqual(times.toSorted((a, b) => a - b));
    expect(entries.at(-1)).toMatchObject({ kind: "decision", decision: { id: rows[0]?.id } });

    const single = await get(`/v1/admin/reviews/${reviewId}`);
    expect(single.status).toBe(200);
    expect(single.size).toBeLessThanOrEqual(MAX_DECIDED_RESPONSE_BYTES);
  }, 120_000);
});
