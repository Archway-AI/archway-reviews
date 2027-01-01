import { describe, it, expect } from "vitest";
import { createAdminQaAndAiHandler, createPublicQaAndAiHandler } from "../../src/api/qa-and-ai.ts";
import { createPublicReadHandler } from "../../src/api/public-read.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { compareFit, fitExcerpts, fitWindow, FIT_PERIOD } from "../../src/domain/fit-evidence.ts";
import { createQaAndAiService } from "../../src/service/qa-and-ai.ts";
import { createWorld, lead, reviewInput } from "../support/world.ts";
import { reviewsAppPool } from "../support/db.ts";

const sample = (n: number) =>
  Array.from({ length: 60 }, (_, i) => ({
    id: String(i),
    revision: 1,
    body: i < n ? "Runs narrow. The toe box is narrow." : "Love the color.",
  }));

const domainOf = (value: object) => (value as { domain?: string }).domain;

describe("Width evidence", () => {
  it.each(["shopify", "commerce"] as const)(
    "cites only the accessible published revision through edits, removal and uninstall on %s",
    async (host) => {
      const w = await createWorld();
      const pool = await reviewsAppPool(w.pool);
      try {
        const { id, publicKey } = await w.core.createTenant({ host, shopKey: "fit.example.com" });
        const qa = createQaAndAiService({
          pool,
          clock: w.clock,
          keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
        });
        const evidence = createPublicQaAndAiHandler({ pool, qaAndAi: qa });
        const read = createPublicReadHandler({ pool });
        const origin = "https://reviews.example";
        const ask = () =>
          evidence(
            new Request(
              origin + "/v1/public/" + publicKey + "/products/boots/fit-evidence?variantId=blue",
            ),
          );
        const publish = async (tenantId: string, body: string, language = "en") => {
          const { reviewId } = await w.core.submitReview(
            tenantId,
            reviewInput({
              subject: { kind: "product", productId: "boots", variantId: "blue" },
              content: { rating: 5, body },
              language,
            }),
          );
          await w.decide(tenantId, reviewId, { action: "publish" }, lead, "publish-" + reviewId);
          return reviewId;
        };
        await publish((await w.tenant()).id, "These run narrow in another shop.");
        await publish(id, "Runs narrow, foreign locale.", "fr");
        const original = "The boots pinch my toes.";
        const idToEdit = await publish(id, original);
        const link = "/v1/" + publicKey + "/reviews/" + idToEdit;
        const check = async (revision: number, quote: string, signal: string) => {
          const response = await ask();
          expect(response.status).toBe(200);
          expect(response.headers.get("cache-control")).toBe("no-store");
          expect(await response.json()).toMatchObject({
            current: {
              sampled: 1,
              matched: 1,
              citations: [{ reviewId: idToEdit, revision, quote, signal, href: link }],
            },
          });
          const review = await read(new Request(origin + link));
          expect(review.status).toBe(200);
          expect(await review.json()).toMatchObject({
            review: { id: idToEdit, body: expect.stringContaining(quote) },
          });
        };
        await check(1, original, "narrow");
        const edited = "My toes have plenty of room.";
        await w.core.submitRevision(id, idToEdit, {
          body: edited + " My order reference is XYZ-100.",
          rating: 1,
        });
        await check(1, original, "narrow");
        await w.decide(id, idToEdit, { action: "publish" }, lead, "publish-edit");
        await check(2, edited, "wide");
        await w.decide(
          id,
          idToEdit,
          {
            action: "unpublish",
            reason: "personal_info",
            evidence: { kind: "span", quote: "My order reference is XYZ-100" },
          },
          lead,
          "remove",
        );
        expect(await (await ask()).json()).toMatchObject({
          current: { sampled: 0, citations: [] },
        });
        expect((await read(new Request(origin + link))).status).toBe(404);
        await publish(id, "Runs narrow in the front.");
        expect((await qa.getFitEvidence(id, "boots")).current.sampled).toBe(1);
        await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [
          id,
          w.clock.now(),
        ]);
        expect((await ask()).status).toBe(404);
        expect((await qa.getFitEvidence(id, "boots")).current.citations).toEqual([]);
      } finally {
        await pool.end();
        await w.close();
      }
    },
  );
  it("labels width evidence as footwear and cites only samples that show footwear evidence", () => {
    const end = Date.UTC(2026, 10, 11);
    const shoes = compareFit(fitWindow(sample(12), end), fitWindow(sample(3), end - FIT_PERIOD));
    expect(domainOf(shoes)).toBe("footwear");
    expect(shoes.current.citations.every((c) => domainOf(c) === "footwear")).toBe(true);

    const rugs = Array.from({ length: 10 }, (_, i) => ({
      id: String(i),
      revision: 1,
      body: "The runner is narrow and the hallway is wide.",
    }));
    const generic = compareFit(fitWindow(rugs, end), fitWindow(rugs, end - FIT_PERIOD));
    expect(domainOf(generic)).toBe("footwear");
    expect(generic.current).toMatchObject({ sampled: 10, matched: 0, citations: [] });
    expect(generic.previous).toMatchObject({ matched: 0, citations: [] });

    const withFit = fitWindow([...rugs, { id: "s", revision: 1, body: "Runs narrow." }], end);
    expect(withFit).toMatchObject({ matched: 1, citations: [{ reviewId: "s", signal: "narrow" }] });
  });
  it("compares equal periods with distinct reviews and no assumptions from star ratings", () => {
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
