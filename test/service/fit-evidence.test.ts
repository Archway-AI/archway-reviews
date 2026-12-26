import { describe, it, expect } from "vitest";
import { createAdminQaAndAiHandler, createPublicQaAndAiHandler } from "../../src/api/qa-and-ai.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { compareFit, fitExcerpts, fitWindow, FIT_PERIOD } from "../../src/domain/fit-evidence.ts";
import { createQaAndAiService } from "../../src/service/qa-and-ai.ts";
import { createWorld, lead, reviewInput } from "../support/world.ts";
describe("Width evidence", () => {
  it("compares equal periods with distinct reviews and no assumptions from star ratings", () => {
    const sample = (n: number) =>
      Array.from({ length: 60 }, (_, i) => ({
        id: String(i),
        revision: 1,
        body: i < n ? "Runs narrow. The toe box is narrow." : "Love the color.",
      }));
    const end = Date.UTC(2026, 10, 11);
    const result = compareFit(fitWindow(sample(12), end), fitWindow(sample(3), end - FIT_PERIOD));
    expect(result).toMatchObject({
      current: { sampled: 60, matched: 12, mentions: { narrow: 12 } },
      previous: { sampled: 60, matched: 3 },
      narrowShareChangePoints: 15,
      recurringNarrowFit: true,
    });
    expect(result.current.from).toBe(result.previous.untilExclusive);
    expect(result.current.citations.length).toBe(3);
  });
  it.each([
    "Not too narrow.",
    "My feet are very narrow.",
    "I thought it was narrow.",
    "Is it too narrow?",
    "Runs narrow, email me at x@example.org.",
    "It isn't too narrow.",
  ])("abstains for %s", (text) => expect(fitExcerpts(text).size).toBe(0));
  it("returns both sides, withholds pending content, respects variants, and drops an erased passage", async () => {
    const w = await createWorld();
    try {
      const tenant = await w.tenant();
      const qa = createQaAndAiService({
        pool: w.pool,
        clock: w.clock,
        keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
      });
      const add = async (body: string, variantId = "blue", publish = true) => {
        const { reviewId } = await w.core.submitReview(
          tenant.id,
          reviewInput({
            subject: { kind: "product", productId: "boots", variantId },
            language: "en",
            content: { rating: 5, body },
          }),
        );
        if (publish)
          await w.decide(tenant.id, reviewId, { action: "publish" }, lead, "pub-" + reviewId);
        return reviewId;
      };
      const remove = await add("Great, but the toe box is narrow.");
      await add("Runs narrow at the front.");
      await add("The width was just right.");
      await add("Runs narrow, hidden.", "blue", false);
      await add("Runs narrow in red.", "red");
      const handle = createPublicQaAndAiHandler({ pool: w.pool, qaAndAi: qa });
      const response = await handle(
        new Request(
          "http://localhost/v1/public/" +
            tenant.publicKey +
            "/products/boots/fit-evidence?variantId=blue",
        ),
      );
      const admin = createAdminQaAndAiHandler({
        qaAndAi: qa,
        authenticate: async () => ({ tenantId: tenant.id, actor: lead }),
      });
      const adminResponse = await admin(
        new Request("http://localhost/v1/admin/ai/products/boots/fit-evidence?variantId=blue"),
      );
      expect(adminResponse.status).toBe(200);
      expect(await adminResponse.json()).toMatchObject({
        status: "mixed",
        current: { sampled: 3 },
      });
      expect(response.headers.get("cache-control")).toBe("no-store");
      const result = await response.json();
      expect(result).toMatchObject({
        status: "mixed",
        current: { sampled: 3, matched: 3, mentions: { narrow: 2, standard: 1 } },
      });
      expect(JSON.stringify(result)).toContain("/reviews/" + remove);
      expect(JSON.stringify(result)).not.toMatch(/hidden|in red/);
      await w.core.eraseReview(tenant.id, remove);
      const after = await qa.getFitEvidence(tenant.id, "boots", "blue");
      expect(JSON.stringify(after)).not.toContain(remove);
      expect(after).toMatchObject({ status: "insufficient", fallback: "read_reviews" });
      expect((await qa.getFitEvidence((await w.tenant()).id, "boots")).current.sampled).toBe(0);
    } finally {
      await w.close();
    }
  });
});
