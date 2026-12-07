// Review finding S7: a product id goes into the public `surrogate-key` header, where a newline
// makes the response throw and a space splits one key into two. The id is validated when it is
// written (a refusal), and the read side leaves out a key it cannot send (a 200 either way).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPublicReadHandler } from "../../src/api/public-read.ts";
import { isSafeKey } from "../../src/domain/content.ts";
import { createWorld, lead, reviewInput, type World } from "../support/world.ts";

describe("ids that reach a header", () => {
  let w: World;
  let tenant: { id: string; publicKey: string };
  beforeAll(async () => {
    w = await createWorld();
    tenant = await w.tenant();
  });
  afterAll(() => w.close());

  it("accepts the ids hosts really use, and nothing that could split or end a header", () => {
    for (const ok of ["123456789", "gid:Product/42", "mug-blue_2", "a.b/c:d", "x".repeat(128)]) {
      expect(isSafeKey(ok), ok).toBe(true);
    }
    for (const bad of [
      "",
      " ",
      "a b",
      "p\nX-Evil: 1",
      "p\r",
      "a\0b",
      "é",
      "x".repeat(129),
      "a,b",
      "a;b",
    ]) {
      expect(isSafeKey(bad), JSON.stringify(bad)).toBe(false);
    }
  });

  it("P5: refuses a review whose product id has a newline, and stores nothing", async () => {
    await expect(
      w.core.submitReview(
        tenant.id,
        reviewInput({ subject: { kind: "product", productId: "p\nX-Evil: 1" } }),
      ),
    ).rejects.toMatchObject({ code: "invalid_subject" });
    expect(
      Number(
        (await w.pool.query("select count(*) n from review where tenant_id = $1", [tenant.id]))
          .rows[0].n,
      ),
    ).toBe(0);
  });

  it("refuses an unsafe variant id and an unsafe product id of any other kind", async () => {
    await expect(
      w.core.submitReview(
        tenant.id,
        reviewInput({ subject: { kind: "product", productId: "p-1", variantId: "v 1" } }),
      ),
    ).rejects.toMatchObject({ code: "invalid_subject" });
    await expect(
      w.core.submitReview(tenant.id, reviewInput({ subject: { kind: "product", productId: "" } })),
    ).rejects.toMatchObject({ code: "invalid_subject" });
  });

  it("answers 200 for a stored review whose product id is unsafe, without that key in the header", async () => {
    // A row from before the check, or from an importer that skipped it: the read must not throw.
    const { reviewId } = await w.core.submitReview(tenant.id, reviewInput());
    await w.decide(tenant.id, reviewId, { action: "publish" }, lead, "pid-1");
    await w.pool.query("update review set product_id = $2 where id = $1", [
      reviewId,
      "p\nX-Evil: 1",
    ]);
    const handle = createPublicReadHandler({ pool: w.pool });
    const res = await handle(new Request(`https://x/v1/${tenant.publicKey}/reviews/${reviewId}`));
    expect(res.status).toBe(200);
    expect(res.headers.get("surrogate-key")).toBe(`review:${reviewId}`);
  });
});
