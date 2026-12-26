import { expect, it } from "vitest";
import { createAdminModerationHandler } from "../../src/api/admin-moderation.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createImportService } from "../../src/service/importers.ts";
import { createReviewCore } from "../../src/service/review-core.ts";
import { reviewsAppPool } from "../support/db.ts";
import { agent, createWorld, lead, moderator } from "../support/world.ts";

it("isolates Shopify and Commerce decisions and exports when the vendor and product IDs collide", async () => {
  const world = await createWorld();
  const pool = await reviewsAppPool(world.pool);
  try {
    const deps = {
      pool,
      clock: world.clock,
      keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
    };
    const core = createReviewCore(deps);
    const importer = createImportService({
      ...deps,
      core,
      resolveProductId: ({ productId }) => productId,
    });
    const stores = [
      { host: "shopify", rating: 1, stars: [1, 0, 0, 0, 0] },
      { host: "commerce", rating: 5, stars: [0, 0, 0, 0, 1] },
    ] as const;
    const seeded = [];
    for (const store of stores) {
      const { host, rating } = store;
      const { id } = await core.createTenant({ host, shopKey: `export-${host}.example` });
      const csv = [
        "Review ID,Product ID,Review Score,Review Content,Review Status,Review Creation Date,Reviewer Display Name,Comment Content,Comment Public",
        `same,17,${rating},Review for ${host},published,2026-01-01T12:00:00Z,Buyer ${host},Private ${host},no`,
      ].join("\n");
      await importer.importYotpoCsv(id, csv);
      const ref = await world.pool.query<{ review_id: string }>(
        "select review_id from review_external_ref where tenant_id=$1 and source_id='same'",
        [id],
      );
      expect(ref.rows).toHaveLength(1);
      seeded.push({ ...store, tenantId: id, reviewId: ref.rows[0]!.review_id });
    }
    for (const { tenantId, reviewId, host, rating, stars } of seeded) {
      const other = seeded.find((store) => store.tenantId !== tenantId)!;
      const get = async (actor: typeof lead | typeof agent, suffix: string, status = 200) => {
        const handler = createAdminModerationHandler({
          core,
          requests: {
            healthCard: async () => {
              throw new Error("Unexpected request health read");
            },
          },
          authenticate: async () => ({ tenantId, actor }),
        });
        const response = await handler(new Request("https://localhost/v1/admin/reviews" + suffix));
        expect(response.status).toBe(status);
        const value: unknown = await response.json();
        expect(JSON.stringify(value)).not.toContain(other.reviewId);
        expect(JSON.stringify(value)).not.toContain("Private " + other.host);
        return value;
      };
      const filter = "?state=published&productId=17";
      expect(await get(moderator, filter)).toMatchObject({
        total: 1,
        items: [
          {
            id: reviewId,
            rating,
            body: "Review for " + host,
            latestReply: { body: "Private " + host, shownOnSite: false },
          },
        ],
      });
      expect(await get(lead, filter + "&export=rows")).toEqual([
        {
          id: reviewId,
          productId: "17",
          subjectKind: "product",
          rating,
          state: "published",
          revisionN: 1,
          submittedAt: "2026-01-01T12:00:00.000Z",
        },
      ]);
      expect(await get(lead, filter + "&export=ratings")).toEqual([
        { scope: "product", id: "17", stars },
      ]);
      for (const actor of [moderator, agent]) {
        for (const format of ["rows", "ratings"])
          expect(await get(actor, filter + "&export=" + format, 403)).toMatchObject({
            error: "actor_not_allowed",
          });
      }
      expect(await get(agent, filter, 403)).toMatchObject({ error: "actor_not_allowed" });
      for (const path of ["", "/replies"])
        expect(await get(lead, "/" + other.reviewId + path, 404)).toMatchObject({
          error: "not_found",
        });
    }
  } finally {
    await pool.end();
    await world.close();
  }
});
