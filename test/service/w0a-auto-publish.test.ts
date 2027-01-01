import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { DEFAULT_PUBLISH_POLICY } from "../../src/domain/policy.ts";
import { createPublicReads } from "../../src/service/public-reads.ts";
import {
  createReviewCore,
  type ReviewCore,
  type ReviewLifecycleEvent,
} from "../../src/service/review-core.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { insertSanitizedMedia } from "../../src/store/requests.ts";
import { createTestDb, type TestDb } from "../support/db.ts";
import { enableMetafieldSync, lead, reviewInput, TestClock } from "../support/world.ts";

describe("W0-A publish_policy.auto_publish_clean (rating-blind, flag-gated)", () => {
  let db: TestDb;
  let core: ReviewCore;
  const clock = new TestClock();
  const events: ReviewLifecycleEvent[] = [];
  let shop = 0;

  beforeAll(async () => {
    db = await createTestDb();
    core = createReviewCore({
      pool: db.pool,
      clock,
      keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
      onReviewEvent: (event) => {
        events.push(event);
      },
    });
  });
  afterAll(() => db.drop());

  async function tenant(autoPublishClean: boolean) {
    const t = await core.createTenant({
      host: "shopify",
      shopKey: `auto-${(shop += 1)}.myshopify.com`,
    });
    await enableMetafieldSync(db.pool, t.id, clock.now());
    const { version } = await core.publishPolicy(
      t.id,
      { ...DEFAULT_PUBLISH_POLICY, auto_publish_clean: autoPublishClean },
      lead,
    );
    return { tenantId: t.id, policyVersion: version };
  }

  async function submit(tenantId: string, rating: number, body: string, n: number) {
    return core.submitReview(
      tenantId,
      reviewInput({
        subject: { kind: "product", productId: `prod-${n}` },
        content: { title: "Mug", body, rating },
        author: { customerId: `cust-${n}`, displayName: "Sam" },
        order: { orderId: `order-${n}`, lineItemId: `li-${n}` },
        verification: { status: "verified_buyer", method: "signed_link" },
      }),
    );
  }

  async function row(reviewId: string) {
    const { rows } = await db.pool.query<{
      state: string;
      published_revision: number | null;
      published_rating: number | null;
    }>("select state::text, published_revision, published_rating from review where id = $1", [
      reviewId,
    ]);
    return rows[0]!;
  }

  async function decisions(reviewId: string) {
    const timeline = await core.auditTimeline((await tenantOf(reviewId))!, reviewId);
    return timeline.flatMap((entry) => (entry.kind === "decision" ? [entry.decision] : []));
  }

  async function tenantOf(reviewId: string) {
    const { rows } = await db.pool.query<{ tenant_id: string }>(
      "select tenant_id from review where id = $1",
      [reviewId],
    );
    return rows[0]?.tenant_id;
  }

  it("publishes a clean 1-star review exactly as it publishes a clean 5-star review", async () => {
    const { tenantId, policyVersion } = await tenant(true);
    const low = await submit(tenantId, 1, "Broke the first week. The handle snapped off.", 1);
    const high = await submit(tenantId, 5, "Keeps my tea warm for an hour. Love it.", 2);

    expect(await row(low.reviewId)).toEqual({
      state: "published",
      published_revision: 1,
      published_rating: 1,
    });
    expect(await row(high.reviewId)).toEqual({
      state: "published",
      published_revision: 1,
      published_rating: 5,
    });

    const shape = (reviewId: string) =>
      decisions(reviewId).then((list) =>
        list.map(({ action, scope, revisionN, actor, stateBefore, stateAfter, commandId }) => ({
          action,
          scope,
          revisionN,
          actor,
          stateBefore,
          stateAfter,
          commandId: commandId.replace(reviewId, "<id>"),
        })),
      );
    const lowShape = await shape(low.reviewId);
    expect(lowShape).toEqual(await shape(high.reviewId));
    // (d) the audit trail names the rule and the policy version that ran it.
    expect(lowShape).toEqual([
      {
        action: "publish",
        scope: "review",
        revisionN: 1,
        actor: { kind: "rule", id: null, role: null, rule: "auto_publish", policyVersion },
        stateBefore: "pending",
        stateAfter: "published",
        commandId: "auto_publish:<id>:1",
      },
    ]);

    const outbox = await core.outbox(tenantId, { open: true });
    for (const id of [low.reviewId, high.reviewId]) {
      expect(
        outbox
          .filter((job) => job.reviewId === id)
          .map((job) => job.kind)
          .toSorted(),
      ).toEqual(
        expect.arrayContaining(["sync_rating", "rewrite_widget_metafield", "purge_cdn"].toSorted()),
      );
      expect(events.filter((e) => e.reviewId === id).map((e) => e.kind)).toEqual([
        "review.submitted",
        "review.published",
      ]);
    }
  });

  it("keeps a flagged 5-star review pending for a person to decide", async () => {
    const { tenantId } = await tenant(true);
    const flagged = await submit(tenantId, 5, "Amazing! Email me at buyer@example.com.", 3);
    expect(await row(flagged.reviewId)).toEqual({
      state: "pending",
      published_revision: null,
      published_rating: null,
    });
    expect(await decisions(flagged.reviewId)).toEqual([]);
    expect(events.filter((e) => e.reviewId === flagged.reviewId).map((e) => e.kind)).toEqual([
      "review.submitted",
    ]);
  });

  it("keeps clean reviews pending when auto_publish_clean is false", async () => {
    const { tenantId } = await tenant(false);
    const clean = await submit(tenantId, 5, "Keeps my tea warm for an hour.", 4);
    expect((await row(clean.reviewId)).state).toBe("pending");
    expect(await decisions(clean.reviewId)).toEqual([]);
  });

  it("auto-publishes a clean edit of a published review and holds a flagged edit", async () => {
    const { tenantId } = await tenant(true);
    const { reviewId } = await submit(tenantId, 4, "Nice mug, solid weight.", 5);
    expect((await row(reviewId)).published_revision).toBe(1);

    await core.submitRevision(tenantId, reviewId, {
      body: "Still great after a month.",
      rating: 2,
    });
    expect(await row(reviewId)).toEqual({
      state: "published",
      published_revision: 2,
      published_rating: 2,
    });
    const afterClean = await decisions(reviewId);
    expect(afterClean.at(-1)).toMatchObject({
      action: "publish",
      scope: "revision",
      revisionN: 2,
      actor: { kind: "rule", rule: "auto_publish" },
    });

    await core.submitRevision(tenantId, reviewId, {
      body: "Call me on 512-555-0199 for details.",
      rating: 5,
    });
    expect(await row(reviewId)).toEqual({
      state: "published",
      published_revision: 2,
      published_rating: 2,
    });
    expect(await decisions(reviewId)).toHaveLength(afterClean.length);
  });

  it("auto-publishes a clean edit of a flagged pending review", async () => {
    const { tenantId } = await tenant(true);
    const { reviewId } = await submit(tenantId, 3, "Write to me: buyer@example.com", 6);
    expect((await row(reviewId)).state).toBe("pending");
    await core.submitRevision(tenantId, reviewId, { body: "Fine mug, does the job.", rating: 3 });
    expect(await row(reviewId)).toEqual({
      state: "published",
      published_revision: 2,
      published_rating: 3,
    });
  });

  it("keeps a waiting photo hidden when the rule publishes the buyer's next text", async () => {
    const { tenantId } = await tenant(true);
    const { reviewId } = await submit(tenantId, 4, "Nice mug, solid weight.", 7);
    const { mediaId } = await withTenantTransaction(db.pool, tenantId, (tx) =>
      insertSanitizedMedia(tx, {
        tenantId,
        reviewId,
        storageKey: `auto/${reviewId}.png`,
        mimeType: "image/png",
        byteLength: 1,
        sha256: "a".repeat(64),
        width: 1,
        height: 1,
        now: clock.now(),
      }),
    );

    await core.submitRevision(tenantId, reviewId, { body: "Still great.", rating: 4 });

    const reads = createPublicReads(db.pool);
    const mediaUrlFor = (id: string) => `https://reviews.example.org/media/${id}`;
    const shown = await reads.review(tenantId, reviewId, mediaUrlFor);
    expect(shown).toMatchObject({ body: "Still great." });
    const publicAnswers = JSON.stringify([
      shown,
      await reads.productPage(tenantId, "prod-7", { mediaUrlFor }),
      await reads.productWidgetBundle(tenantId, "prod-7", { mediaUrlFor }),
    ]);
    expect(publicAnswers).not.toContain(mediaId);
    expect(await reads.publishedMediaBlobRef(tenantId, mediaId)).toBeNull();
    const queue = await core.moderationQueue(tenantId);
    expect(queue.map((item) => item.review.media?.map((photo) => photo.status))).toEqual([
      ["pending"],
    ]);
  });
});
