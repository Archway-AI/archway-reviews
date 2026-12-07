// Tenant = (host, shop). Every key and query carries the tenant, so one tenant can neither read nor
// move another's review, and the schema refuses a row that points across tenants.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createWorld, lead, reviewInput, type World } from "../support/world.ts";

describe("tenancy", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  it("finds nothing for another tenant's review id, on every operation", async () => {
    const a = await w.tenant();
    const b = await w.tenant();
    const { reviewId } = await w.core.submitReview(a.id, reviewInput());
    const quote = { kind: "span" as const, quote: "tea" };

    await expect(
      w.core.decide(b.id, reviewId, { action: "publish" }, lead, "x-1"),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      w.core.decide(
        b.id,
        reviewId,
        { action: "reject", reason: "unrelated", evidence: quote },
        lead,
        "x-2",
      ),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      w.core.submitRevision(b.id, reviewId, { body: "x", rating: 3 }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(w.core.eraseReview(b.id, reviewId)).rejects.toMatchObject({ code: "not_found" });
    await expect(w.core.moderationItem(b.id, reviewId)).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(w.core.auditTimeline(b.id, reviewId)).rejects.toMatchObject({ code: "not_found" });
    expect(await w.core.moderationQueue(b.id)).toEqual([]);
    expect((await w.core.moderationQueue(a.id)).map((i) => i.review.id)).toEqual([reviewId]);
    expect(
      (await w.pool.query("select state from review where id = $1", [reviewId])).rows[0].state,
    ).toBe("pending");
  });

  it("scopes the command id to the tenant: two tenants may use the same one", async () => {
    const a = await w.tenant();
    const b = await w.tenant();
    const ra = (await w.core.submitReview(a.id, reviewInput())).reviewId;
    const rb = (await w.core.submitReview(b.id, reviewInput())).reviewId;
    await w.core.decide(a.id, ra, { action: "publish" }, lead, "same-id");
    await w.core.decide(b.id, rb, { action: "publish" }, lead, "same-id");
    expect(
      (await w.pool.query("select count(*) n from decision where command_id = 'same-id'")).rows[0]
        .n,
    ).toBe("2");
  });

  it("refuses a command id that already belongs to another review in the same tenant", async () => {
    const a = await w.tenant();
    const r1 = (await w.core.submitReview(a.id, reviewInput())).reviewId;
    const r2 = (await w.core.submitReview(a.id, reviewInput())).reviewId;
    await w.core.decide(a.id, r1, { action: "publish" }, lead, "dup-id");
    await expect(
      w.core.decide(a.id, r2, { action: "publish" }, lead, "dup-id"),
    ).rejects.toMatchObject({ code: "command_conflict" });
  });

  it("refuses at the schema a row whose tenant does not own the review", async () => {
    const a = await w.tenant();
    const b = await w.tenant();
    const { reviewId } = await w.core.submitReview(a.id, reviewInput());
    await expect(
      w.pool.query(
        `insert into reply (tenant_id, review_id, shown_on_site, emailed, body, author_id, posted_at)
         values ($1, $2, true, false, 'x', 'p', now())`,
        [b.id, reviewId],
      ),
    ).rejects.toMatchObject({ code: "23503" });
  });

  it("keeps a shop to one tenant per host, and gives each its own public key", async () => {
    const a = await w.core.createTenant({ host: "shopify", shopKey: "dup.myshopify.com" });
    await expect(
      w.core.createTenant({ host: "shopify", shopKey: "dup.myshopify.com" }),
    ).rejects.toMatchObject({ code: "23505" });
    const c = await w.core.createTenant({ host: "commerce", shopKey: "dup.myshopify.com" });
    expect(c.publicKey).not.toBe(a.publicKey);
  });

  it("gives an unknown tenant id the same not_found", async () => {
    await expect(
      w.core.submitReview("5b0f6a2e-0d7e-4f0e-9a43-3a1d6b1f5c11", reviewInput()),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(w.core.submitReview("not-a-uuid", reviewInput())).rejects.toMatchObject({
      code: "not_found",
    });
  });
});
