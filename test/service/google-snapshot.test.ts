import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createGoogleFeedService } from "../../src/service/google-feed.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, DAY, lead, reviewInput, type World } from "../support/world.ts";

let w: World;
let pool: Awaited<ReturnType<typeof reviewsAppPool>>;

beforeAll(async () => {
  w = await createWorld();
  pool = await reviewsAppPool(w.pool, 1);
});
afterAll(async () => {
  await pool.end();
  await w.close();
});

async function published(host: "shopify" | "commerce") {
  const { id } = await w.core.createTenant({ host, shopKey: `${randomUUID()}.example.com` });
  const { reviewId } = await w.core.submitReview(id, reviewInput());
  await w.decide(id, reviewId, { action: "publish" }, lead, "publish");
  const deps = { pool, clock: w.clock, core: w.core };
  const google = createGoogleFeedService(deps);
  const { token } = await google.rotateToken(id);

  async function state() {
    const result = await w.pool.query<{ state: string }>(
      "select state from feed_entry where tenant_id = $1 and review_id = $2",
      [id, reviewId],
    );
    return result.rows[0]?.state;
  }

  async function duringLookup(change: () => Promise<void>) {
    const calls: { tenantId: string; productIds: readonly string[]; held: number }[] = [];
    const errors: unknown[] = [];
    const service = createGoogleFeedService({
      ...deps,
      catalog: {
        async resolveProducts(tenantId, productIds) {
          calls.push({ tenantId, productIds, held: pool.totalCount - pool.idleCount });
          await change();
          return new Map([
            [
              "prod-1",
              {
                productId: "prod-1",
                title: "Catalog mug",
                productUrl: "https://shop.example.com/products/mug",
                handle: "mug",
                brand: null,
                sku: null,
                gtin: null,
                mpn: null,
              },
            ],
          ]);
        },
      },
      onCatalogError: (error) => errors.push(error),
    });
    const xml = await service.generateFeedForToken(token);
    // A resolver failure normally falls back to IDs. Never let that hide a failed mutation.
    expect(errors).toEqual([]);
    expect(calls).toEqual([{ tenantId: id, productIds: ["prod-1"], held: 0 }]);
    return xml;
  }

  return { id, reviewId, google, token, state, duringLookup };
}

it.each(["shopify", "commerce"] as const)(
  "renders only the latest approved %s correction when the catalog returns",
  async (host) => {
    const shop = await published(host);
    const other = await published(host);
    const { id, reviewId } = shop;
    const xml = await shop.duringLookup(async () => {
      await w.core.submitRevision(id, reviewId, { body: "The handle chipped.", rating: 1 });
      await w.decide(id, reviewId, { action: "publish" }, lead, "approve-correction");
      await w.core.submitRevision(id, reviewId, { body: "Still awaiting approval.", rating: 5 });
    });
    expect(xml?.match(/<review>/g)).toHaveLength(1);
    expect(xml).toContain(`<review_id>${reviewId}</review_id>`);
    expect(xml).toContain("<product_name>Catalog mug</product_name>");
    expect(xml).toContain("<content>The handle chipped.</content>");
    expect(xml).toContain('<overall min="1" max="5">1</overall>');
    expect(xml).not.toContain("Keeps my tea warm");
    expect(xml).not.toContain("Still awaiting approval.");
    expect(xml).not.toContain(other.reviewId);
    expect(await shop.state()).toBe("sent");
    expect(await other.state()).toBe("not_sent");
  },
);

it("omits a never-sent review marked as spam during lookup", async () => {
  const shop = await published("commerce");
  const xml = await shop.duringLookup(async () => {
    await w.decide(
      shop.id,
      shop.reviewId,
      { action: "unpublish", reason: "unrelated", evidence: { kind: "span", quote: "tea" } },
      lead,
      "unpublish",
    );
  });
  expect(xml).toContain("<reviews>");
  expect(xml).not.toContain("<review>");
  expect(await shop.state()).toBe("not_sent");
});

it.each(["confidential", "unrelated"] as const)(
  "respects a %s unpublish during lookup after the review was sent",
  async (reason) => {
    const shop = await published("shopify");
    expect(await shop.google.generateFeedForToken(shop.token)).toContain(shop.reviewId);
    expect(await shop.state()).toBe("sent");
    const xml = await shop.duringLookup(async () => {
      await w.decide(
        shop.id,
        shop.reviewId,
        { action: "unpublish", reason, evidence: { kind: "span", quote: "tea" } },
        lead,
        "unpublish",
      );
    });
    if (reason === "confidential") {
      expect(xml).toContain("<reviews>");
      expect(xml).not.toContain("<review>");
      expect(xml).not.toContain("Keeps my tea warm");
      expect(await shop.state()).toBe("withdrawn");
    } else {
      expect(xml).toContain(shop.reviewId);
      expect(xml).toContain("<is_spam>true</is_spam>");
      expect(await shop.state()).toBe("sent_as_spam");
    }
  },
);

it.each(["uninstall", "reinstall", "token expiry"])(
  "returns no Google feed and records no send after %s during lookup",
  async (change) => {
    const shop = await published("commerce");
    const xml = await shop.duringLookup(async () => {
      if (change === "token expiry") {
        await shop.google.rotateToken(shop.id);
        w.clock.advance(8 * DAY);
      } else {
        await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [
          shop.id,
          w.clock.now(),
        ]);
        if (change === "reinstall") {
          await w.pool.query("update tenant set uninstalled_at = null where id = $1", [shop.id]);
        }
      }
    });
    expect(xml).toBeNull();
    expect(await shop.state()).toBe("not_sent");
  },
);
