import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createProductGroupsHandler } from "../../src/api/product-groups.ts";
import {
  parseProductGroupInput,
  parseProductGroupMemberInput,
} from "../../src/domain/product-groups.ts";
import {
  createProductGroupService,
  type ProductGroupService,
} from "../../src/service/product-groups.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import {
  queryProductGroupRollup,
  querySharedProductReviews,
} from "../../src/store/product-groups.ts";
import { createWorld, lead, MINUTE, moderator, reviewInput, type World } from "../support/world.ts";

describe("Product review groups: SKU families, bundles and multi-store sharing (R6)", () => {
  let w: World;
  let groups: ProductGroupService;
  let seq = 0;

  beforeAll(async () => {
    w = await createWorld();
    groups = createProductGroupService({ pool: w.pool, clock: w.clock });
  });
  afterAll(() => w.close());

  type Outcome = "publish" | "reject" | "pending";

  async function seedReview(
    tenantId: string,
    productId: string,
    rating: number,
    opts: {
      verified?: boolean;
      outcome?: Outcome;
      body?: string;
      affiliation?: "none" | "employee" | "affiliated";
      incentive?: {
        kind: "none" | "coupon" | "points" | "product" | "free_product";
        disclosed: boolean;
      };
    } = {},
  ): Promise<string> {
    seq += 1;
    w.clock.advance(MINUTE);
    const body = opts.body ?? `Review number ${seq} about this product`;
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({
        subject: { kind: "product", productId },
        content: { title: `Title ${seq}`, body, rating },
        author: {
          customerId: `cust-${seq}`,
          displayName: `Shopper ${seq}`,
          email: `s${seq}@example.com`,
        },
        order: { orderId: `order-${seq}`, lineItemId: `li-${seq}` },
        verification:
          opts.verified === false
            ? { status: "unverified", method: "none" }
            : { status: "verified_buyer", method: "signed_link", verifiedAt: w.clock.now() },
        ...(opts.affiliation ? { affiliation: opts.affiliation } : {}),
        ...(opts.incentive ? { incentive: opts.incentive } : {}),
      }),
    );
    const outcome = opts.outcome ?? "publish";
    if (outcome === "publish") {
      await w.decide(tenantId, reviewId, { action: "publish" }, lead, `pub-${seq}`);
    } else if (outcome === "reject") {
      await w.decide(
        tenantId,
        reviewId,
        { action: "reject", reason: "unrelated", evidence: { kind: "span", quote: "Review" } },
        lead,
        `rej-${seq}`,
      );
    }
    return reviewId;
  }

  describe("domain validation", () => {
    it("parses a group and refuses unsafe keys, unknown scopes and control characters", () => {
      expect(
        parseProductGroupInput({ groupKey: "tee-family", scope: "sku_family", title: " Tee " }),
      ).toEqual({
        groupKey: "tee-family",
        scope: "sku_family",
        title: "Tee",
      });
      for (const bad of [
        { groupKey: "", scope: "sku_family", title: "x" },
        { groupKey: "has space", scope: "sku_family", title: "x" },
        { groupKey: "k", scope: "galaxy", title: "x" },
        { groupKey: "k", scope: "bundle", title: "bad\u0007title" },
        { groupKey: "k", scope: "bundle", title: "   " },
        { groupKey: "k", scope: "bundle", title: "x", extra: true },
      ]) {
        expect(() => parseProductGroupInput(bad)).toThrow(
          expect.objectContaining({ code: "invalid_command" }),
        );
      }
    });

    it("parses members, defaults the role and refuses duplicates and unsafe product ids", () => {
      expect(
        parseProductGroupMemberInput([{ productId: "a" }, { productId: "b", role: "variant" }]),
      ).toEqual([
        { productId: "a", role: "member" },
        { productId: "b", role: "variant" },
      ]);
      for (const bad of [
        [],
        [{ productId: "a" }, { productId: "a" }],
        [{ productId: "a\nb" }],
        [{ productId: "a", role: "owner" }],
        "a",
      ]) {
        expect(() => parseProductGroupMemberInput(bad)).toThrow(
          expect.objectContaining({ code: "invalid_command" }),
        );
      }
    });
  });

  it("deletes a group lead-only, re-syncs former members' rollups and 404s a missing group", async () => {
    const { id: t } = await w.tenant();
    const other = await w.tenant();
    await seedReview(t, "tee-red", 5);
    await seedReview(t, "tee-blue", 2);
    await groups.createGroup(t, { groupKey: "tee", scope: "sku_family", title: "Tee" }, [
      { productId: "tee-red", role: "primary" },
      { productId: "tee-blue", role: "variant" },
    ]);
    expect((await groups.rollup(t, "tee-red")).publishedCount).toBe(2);

    await expect(groups.deleteGroup(t, "tee", moderator)).rejects.toMatchObject({
      code: "actor_not_allowed",
    });
    await expect(groups.deleteGroup(other.id, "tee", lead)).rejects.toMatchObject({
      code: "not_found",
    });
    expect(await groups.listGroups(t)).toHaveLength(1);

    expect(await groups.deleteGroup(t, "tee", lead)).toEqual({
      deleted: true,
      productIds: ["tee-blue", "tee-red"],
    });
    expect(await groups.listGroups(t)).toEqual([]);
    expect(await groups.rollup(t, "tee-red")).toMatchObject({ publishedCount: 1, groupKeys: [] });
    expect(await groups.rollup(t, "tee-blue")).toMatchObject({ publishedCount: 1, groupKeys: [] });
    await expect(groups.deleteGroup(t, "tee", lead)).rejects.toMatchObject({ code: "not_found" });
  });

  it("shares verified reviews and histogram across a SKU family (Red + Blue)", async () => {
    const { id: t } = await w.tenant();
    await seedReview(t, "tee-red", 5);
    await seedReview(t, "tee-red", 4, { verified: false });
    await seedReview(t, "tee-blue", 2);

    const before = await groups.rollup(t, "tee-red");
    expect(before).toMatchObject({
      publishedCount: 2,
      groupKeys: [],
      includesCrossStoreShares: false,
    });

    const group = await groups.upsertGroup(t, {
      groupKey: "tee",
      scope: "sku_family",
      title: "Classic Tee",
    });
    expect(group.productIds).toEqual([]);
    const withMembers = await groups.addMembers(t, "tee", [
      { productId: "tee-red", role: "primary" },
      { productId: "tee-blue", role: "variant" },
    ]);
    expect(withMembers.productIds).toEqual(["tee-blue", "tee-red"]);

    for (const product of ["tee-red", "tee-blue"]) {
      const rollup = await groups.rollup(t, product);
      expect(rollup).toEqual({
        productId: product,
        groupKeys: ["tee"],
        publishedCount: 3,
        verifiedCount: 2,
        averageRating: 11 / 3,
        verifiedAverageRating: 3.5,
        histogram: { 1: 0, 2: 1, 3: 0, 4: 1, 5: 1 },
        includesCrossStoreShares: false,
      });
    }

    const items = await groups.sharedReviews(t, "tee-red");
    expect(items).toHaveLength(3);
    expect(items.map((i) => i.sourceProductId)).toEqual(["tee-blue", "tee-red", "tee-red"]);
    expect(items[0]).toMatchObject({
      isSharedFromSibling: true,
      isCrossStoreShare: false,
      rating: 2,
    });
    expect(items[1]).toMatchObject({ isSharedFromSibling: false, verifiedBuyer: false });
    expect(items.every((i) => i.insiderLabel === null && i.incentiveDisclosed === false)).toBe(
      true,
    );
    expect(Object.keys(items[0]!).toSorted()).toEqual(
      [
        "authorDisplayName",
        "body",
        "id",
        "incentiveDisclosed",
        "incentiveDisclosure",
        "insiderLabel",
        "isCrossStoreShare",
        "isSharedFromSibling",
        "publishedAt",
        "rating",
        "sourceProductId",
        "sourceTenantId",
        "title",
        "verifiedBuyer",
      ].toSorted(),
    );

    const page2 = await groups.sharedReviews(t, "tee-red", { limit: 2, offset: 2 });
    expect(page2.map((i) => i.id)).toEqual([items[2]!.id]);
    await expect(groups.sharedReviews(t, "tee-red", { limit: 0 })).rejects.toMatchObject({
      code: "invalid_command",
    });

    expect(await groups.removeMember(t, "tee", "tee-blue")).toEqual({ removed: true });
    expect((await groups.rollup(t, "tee-red")).publishedCount).toBe(2);
    expect(await groups.removeMember(t, "tee", "tee-blue")).toEqual({ removed: false });
  });

  it("counts a review reached through overlapping sku_family and bundle groups exactly once", async () => {
    const { id: t } = await w.tenant();
    const onA = await seedReview(t, "prod-a", 5);
    await seedReview(t, "prod-b", 3);
    await seedReview(t, "prod-c", 1);

    await groups.upsertGroup(t, { groupKey: "fam", scope: "sku_family", title: "Family" });
    await groups.addMembers(t, "fam", [{ productId: "prod-a" }, { productId: "prod-b" }]);
    await groups.upsertGroup(t, { groupKey: "kit", scope: "bundle", title: "Kit" });
    await groups.addMembers(t, "kit", [
      { productId: "prod-a", role: "bundle_component" },
      { productId: "prod-c", role: "bundle_component" },
      { productId: "prod-b", role: "bundle_component" },
    ]);

    const rollup = await groups.rollup(t, "prod-a");
    expect(rollup.groupKeys).toEqual(["fam", "kit"]);
    expect(rollup.publishedCount).toBe(3);
    expect(rollup.histogram).toEqual({ 1: 1, 2: 0, 3: 1, 4: 0, 5: 1 });
    expect(rollup.averageRating).toBe(3);

    const fromC = await groups.rollup(t, "prod-c");
    expect(fromC.groupKeys).toEqual(["kit"]);
    expect(fromC.publishedCount).toBe(3);

    const items = await groups.sharedReviews(t, "prod-b");
    expect(items.filter((i) => i.id === onA)).toHaveLength(1);
    expect(new Set(items.map((i) => i.id)).size).toBe(items.length);

    const again = await groups.addMembers(t, "fam", [{ productId: "prod-a", role: "primary" }]);
    expect(again.productIds).toEqual(["prod-a", "prod-b"]);
    await expect(groups.addMembers(t, "missing", [{ productId: "x" }])).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it.each(["shopify", "commerce"] as const)(
    "keeps the %s public histogram and pages aligned as overlapping shares disappear",
    async (host) => {
      const owner = await w.core.createTenant({
        host: host === "shopify" ? "commerce" : "shopify",
        shopKey: `source-for-${host}.example`,
      });
      const target = await w.core.createTenant({ host, shopKey: `destination-${host}.example` });
      const local = await seedReview(target.id, "mug", 3);
      const red = await seedReview(owner.id, "red", 1);
      const blue = await seedReview(owner.id, "blue", 5);
      await seedReview(owner.id, "red", 4, { outcome: "pending" });
      const handle = createProductGroupsHandler({
        pool: w.pool,
        productGroups: groups,
        authenticate: async () => null,
      });
      const url = `https://reviews.example/v1/public/${target.publicKey}/products/mug`;
      const read = async (view: string) => {
        const res = await handle(new Request(`${url}/${view}`));
        expect(res.status).toBe(200);
        return res.json();
      };
      async function check(groupKeys: string[], ids: string[], averageRating: number) {
        expect(await read("group-rollup")).toMatchObject({
          groupKeys,
          publishedCount: ids.length,
          averageRating,
          histogram: {
            1: Number(ids.includes(red)),
            2: 0,
            3: 1,
            4: 0,
            5: Number(ids.includes(blue)),
          },
          includesCrossStoreShares: groupKeys.length > 0,
        });
        for (let offset = 0; offset <= ids.length; offset++) {
          const page = await read(`group-reviews?limit=1&offset=${offset}`);
          expect(page).toMatchObject({
            reviews: ids
              .slice(offset, offset + 1)
              .map((id) => ({ id, isCrossStoreShare: id !== local })),
          });
          expect(JSON.stringify(page)).not.toContain(owner.id);
        }
      }
      const share = async (groupKey: string, products: string[]) => {
        await groups.createGroup(
          owner.id,
          { groupKey, scope: "sku_family", title: groupKey },
          products.map((productId) => ({ productId })),
        );
        return groups.grantShare(owner.id, {
          groupKey,
          targetTenantId: target.id,
          targetProductId: "mug",
        });
      };
      const colors = await share("colors", ["red", "blue"]);
      const seasonal = await share("seasonal", ["red"]);
      await check([], [local], 3);
      await groups.acceptShare(target.id, colors.id);
      await groups.acceptShare(target.id, seasonal.id);
      await check(["colors", "seasonal"], [blue, red, local], 3);

      // Red remains visible via the second grant until the recipient revokes it.
      expect(await groups.removeMember(owner.id, "colors", "red")).toEqual({ removed: true });
      await check(["colors", "seasonal"], [blue, red, local], 3);
      expect(await groups.revokeIncomingShare(target.id, seasonal.id)).toEqual({ revoked: true });
      await check(["colors"], [blue, local], 4);
      expect(await groups.revokeIncomingShare(target.id, seasonal.id)).toEqual({ revoked: false });
      await groups.revokeShare(owner.id, {
        groupKey: "colors",
        targetTenantId: target.id,
        targetProductId: "mug",
      });
      await check([], [local], 3);
      expect((await groups.rollup(owner.id, "red")).publishedCount).toBe(1);
    },
  );

  it("keeps existing member roles when preserveExistingRoles is set", async () => {
    const { id: t } = await w.tenant();
    await groups.upsertGroup(t, { groupKey: "keep", scope: "sku_family", title: "Keep" });
    await groups.addMembers(t, "keep", [{ productId: "sku-a", role: "primary" }]);

    const kept = await groups.addMembers(
      t,
      "keep",
      [{ productId: "sku-a" }, { productId: "sku-b" }],
      { preserveExistingRoles: true },
    );
    expect(kept.productIds).toEqual(["sku-a", "sku-b"]);
    const roles = async () =>
      (
        await withTenantTransaction(w.pool, t, (db) =>
          db.query<{ product_id: string; role: string }>(
            `select m.product_id, m.role from product_review_group_member m
             join product_review_group g on g.id = m.group_id and g.tenant_id = m.tenant_id
             where g.tenant_id = $1 and g.group_key = 'keep' order by m.product_id`,
            [t],
          ),
        )
      ).rows;
    expect(await roles()).toEqual([
      { product_id: "sku-a", role: "primary" },
      { product_id: "sku-b", role: "member" },
    ]);

    await groups.addMembers(t, "keep", [{ productId: "sku-a" }]);
    expect((await roles())[0]).toEqual({ product_id: "sku-a", role: "member" });
  });

  it("matches a revision-joined reference across shares, siblings and overlapping groups, and reads revisions only for the page", async () => {
    const { id: owner } = await w.tenant("parity-owner.myshopify.com");
    const { id: target } = await w.tenant("parity-target.myshopify.com");
    await seedReview(owner, "a1", 5);
    await seedReview(owner, "a1", 1, { verified: false });
    await seedReview(owner, "a2", 4);
    await seedReview(owner, "a3", 2);
    await seedReview(target, "t1", 3);
    await seedReview(target, "t1-sibling", 5, { verified: false });
    await seedReview(owner, "a1", 5, { outcome: "pending" });
    await seedReview(owner, "a2", 5, { outcome: "reject" });
    await seedReview(owner, "a-unshared", 1);
    await seedReview(target, "t-unrelated", 1);

    await groups.upsertGroup(owner, { groupKey: "family", scope: "sku_family", title: "Family" });
    await groups.addMembers(owner, "family", [{ productId: "a1" }, { productId: "a2" }]);
    await groups.upsertGroup(owner, { groupKey: "bundle", scope: "bundle", title: "Bundle" });
    await groups.addMembers(owner, "bundle", [{ productId: "a2" }, { productId: "a3" }]);
    await groups.upsertGroup(target, { groupKey: "own", scope: "sku_family", title: "Own" });
    await groups.addMembers(target, "own", [{ productId: "t1" }, { productId: "t1-sibling" }]);
    for (const groupKey of ["family", "bundle"]) {
      const share = await groups.grantShare(owner, {
        groupKey,
        targetTenantId: target,
        targetProductId: "t1",
      });
      await groups.acceptShare(target, share.id);
    }

    const { rows: reference } = await w.pool.query<{
      id: string;
      sourceTenantId: string;
      sourceProductId: string;
      rating: number;
      title: string;
      body: string;
      verifiedBuyer: boolean;
    }>(
      `select r.id, r.tenant_id as "sourceTenantId", r.product_id as "sourceProductId",
              v.rating, v.title, v.body,
              (r.app_verification_status = 'verified_buyer') as "verifiedBuyer"
       from review r
       join review_revision v on v.review_id = r.id and v.n = r.published_revision
       where r.state = 'published' and r.subject_kind = 'product'
         and ((r.tenant_id = $1 and r.product_id in ('a1', 'a2', 'a3'))
           or (r.tenant_id = $2 and r.product_id in ('t1', 't1-sibling')))
       order by r.published_at desc nulls last, r.id desc`,
      [owner, target],
    );
    expect(reference.map((row) => row.rating).toSorted()).toEqual([1, 2, 3, 4, 5, 5]);

    const verified = reference.filter((row) => row.verifiedBuyer);
    const sum = (rows: typeof reference) => rows.reduce((total, row) => total + row.rating, 0);
    expect(await groups.rollup(target, "t1")).toEqual({
      productId: "t1",
      groupKeys: ["bundle", "family", "own"],
      publishedCount: 6,
      verifiedCount: 4,
      averageRating: sum(reference) / 6,
      verifiedAverageRating: sum(verified) / 4,
      histogram: { 1: 1, 2: 1, 3: 1, 4: 1, 5: 2 },
      includesCrossStoreShares: true,
    });

    const all = await groups.sharedReviews(target, "t1");
    expect(
      all.map(({ id, sourceTenantId, sourceProductId, rating, title, body, verifiedBuyer }) => ({
        id,
        sourceTenantId,
        sourceProductId,
        rating,
        title,
        body,
        verifiedBuyer,
      })),
    ).toEqual(reference);
    expect(all.map((item) => [item.sourceProductId, item.isSharedFromSibling])).toEqual(
      reference.map((row) => [row.sourceProductId, row.sourceProductId === "t1-sibling"]),
    );
    expect(all.map((item) => item.isCrossStoreShare)).toEqual(
      reference.map((row) => row.sourceTenantId === owner),
    );
    const paged = [];
    for (const offset of [0, 2, 4, 6]) {
      paged.push(...(await groups.sharedReviews(target, "t1", { limit: 2, offset })));
    }
    expect(paged).toEqual(all);

    const client = await w.pool.connect();
    try {
      await client.query("begin");
      await client.query("set local enable_seqscan = off");
      await client.query("select set_config('app.workspace_id', $1, true)", [target]);
      const reads = async () => {
        const { rows } = await client.query<{
          relname: string;
          seqScans: number;
          indexScans: number;
          rowsByIndex: number;
        }>(
          `select relname, seq_scan::int as "seqScans", coalesce(idx_scan, 0)::int as "indexScans",
             coalesce(idx_tup_fetch, 0)::int as "rowsByIndex"
           from pg_stat_xact_all_tables
           where schemaname = 'public'
             and relname in ('review', 'review_revision', 'product_rating_summary')`,
        );
        return new Map(rows.map((row) => [row.relname, row]));
      };
      const summaryKeyScans = async () =>
        (
          await client.query<{ scans: number }>(
            `select pg_stat_get_xact_numscans('public.product_rating_summary_pkey'::regclass)::int
               as scans`,
          )
        ).rows[0]?.scans ?? 0;

      const before = await reads();
      await queryProductGroupRollup(client, target, "t1");
      const afterRollup = await reads();
      expect(await summaryKeyScans()).toBeGreaterThan(0);
      expect(afterRollup.get("product_rating_summary")?.seqScans).toBe(0);
      expect(afterRollup.get("review")).toEqual(before.get("review"));
      expect(afterRollup.get("review_revision")).toEqual(before.get("review_revision"));

      await querySharedProductReviews(client, target, "t1", { limit: 2 });
      const afterPage = await reads();
      expect(afterPage.get("review")?.seqScans).toBe(0);
      expect(afterPage.get("review_revision")?.seqScans).toBe(0);
      expect(
        (afterPage.get("review_revision")?.rowsByIndex ?? 0) -
          (afterRollup.get("review_revision")?.rowsByIndex ?? 0),
      ).toBe(2);
    } finally {
      await client.query("rollback").catch(() => {});
      client.release();
    }
  });

  it("shares a group to a sister storefront's product, and revoking removes it at once", async () => {
    const { id: a } = await w.tenant("brand-us.myshopify.com");
    const { id: b } = await w.tenant("brand-uk.myshopify.com");
    await seedReview(a, "product-us-1", 5);
    await seedReview(a, "product-us-1-xl", 4);
    await seedReview(a, "product-us-other", 1);
    await seedReview(b, "product-uk-1", 3);

    await groups.upsertGroup(a, { groupKey: "hero", scope: "sister_storefront", title: "Hero" });
    await groups.addMembers(a, "hero", [
      { productId: "product-us-1" },
      { productId: "product-us-1-xl" },
    ]);

    expect((await groups.rollup(b, "product-uk-1")).publishedCount).toBe(1);

    const share = await groups.grantShare(a, {
      groupKey: "hero",
      targetTenantId: b,
      targetProductId: "product-uk-1",
    });
    expect(share).toMatchObject({
      ownerTenantId: a,
      targetTenantId: b,
      targetProductId: "product-uk-1",
      status: "pending",
    });
    expect((await groups.rollup(b, "product-uk-1")).publishedCount).toBe(1);
    const accepted = await groups.acceptShare(b, share.id);
    expect(accepted.status).toBe("accepted");
    const again = await groups.grantShare(a, {
      groupKey: "hero",
      targetTenantId: b,
      targetProductId: "product-uk-1",
    });
    expect(again.id).toBe(share.id);
    expect(again.status).toBe("accepted");

    const shared = await groups.rollup(b, "product-uk-1");
    expect(shared).toMatchObject({
      groupKeys: ["hero"],
      publishedCount: 3,
      averageRating: 4,
      histogram: { 1: 0, 2: 0, 3: 1, 4: 1, 5: 1 },
      includesCrossStoreShares: true,
    });
    const items = await groups.sharedReviews(b, "product-uk-1");
    expect(items.filter((i) => i.isCrossStoreShare).map((i) => i.sourceTenantId)).toEqual([a, a]);
    expect(items.some((i) => i.sourceProductId === "product-us-other")).toBe(false);

    expect((await groups.rollup(a, "product-us-1")).includesCrossStoreShares).toBe(false);
    expect((await groups.rollup(b, "product-uk-2")).publishedCount).toBe(0);

    expect(
      await groups.revokeShare(b, {
        groupKey: "hero",
        targetTenantId: a,
        targetProductId: "product-uk-1",
      }),
    ).toEqual({ revoked: false });
    expect((await groups.rollup(b, "product-uk-1")).publishedCount).toBe(3);

    expect(
      await groups.revokeShare(a, {
        groupKey: "hero",
        targetTenantId: b,
        targetProductId: "product-uk-1",
      }),
    ).toEqual({ revoked: true });
    const after = await groups.rollup(b, "product-uk-1");
    expect(after).toMatchObject({
      publishedCount: 1,
      groupKeys: [],
      includesCrossStoreShares: false,
    });
    expect(await groups.sharedReviews(b, "product-uk-1")).toHaveLength(1);

    await expect(
      groups.grantShare(a, { groupKey: "hero", targetTenantId: a, targetProductId: "x" }),
    ).rejects.toMatchObject({ code: "invalid_reference" });
    await expect(
      groups.grantShare(a, {
        groupKey: "hero",
        targetTenantId: "00000000-0000-4000-8000-000000000000",
        targetProductId: "x",
      }),
    ).rejects.toMatchObject({ code: "invalid_reference" });
    await expect(
      groups.grantShare(a, { groupKey: "nope", targetTenantId: b, targetProductId: "x" }),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("FTC 16 CFR 465: includes 1-star and 5-star published reviews, never pending or rejected", async () => {
    const { id: t } = await w.tenant();
    await groups.upsertGroup(t, { groupKey: "mug", scope: "sku_family", title: "Mug" });
    await groups.addMembers(t, "mug", [{ productId: "mug-white" }, { productId: "mug-black" }]);
    await seedReview(t, "mug-white", 1);
    await seedReview(t, "mug-black", 5);
    await seedReview(t, "mug-black", 5, { outcome: "pending", body: "PENDING SECRET TEXT here" });
    await seedReview(t, "mug-white", 2, { outcome: "reject", body: "Review REJECTED SECRET TEXT" });

    const rollup = await groups.rollup(t, "mug-white");
    expect(rollup.publishedCount).toBe(2);
    expect(rollup.histogram).toEqual({ 1: 1, 2: 0, 3: 0, 4: 0, 5: 1 });
    expect(rollup.averageRating).toBe(3);

    const items = await groups.sharedReviews(t, "mug-white");
    expect(items.map((i) => i.rating).toSorted()).toEqual([1, 5]);
    expect(JSON.stringify(items)).not.toMatch(/SECRET/);
  });

  it("carries FTC insider and incentive disclosures onto shared sibling and cross-store reviews", async () => {
    const { id: owner } = await w.tenant("disclose-owner.myshopify.com");
    const { id: target } = await w.tenant("disclose-target.myshopify.com");
    const employeeId = await seedReview(owner, "lamp-brass", 5, { affiliation: "employee" });
    const affiliatedId = await seedReview(owner, "lamp-brass", 4, {
      affiliation: "affiliated",
      incentive: { kind: "coupon", disclosed: true },
    });
    const plainId = await seedReview(owner, "lamp-steel", 1);
    await groups.upsertGroup(owner, { groupKey: "lamp", scope: "sku_family", title: "Lamp" });
    await groups.addMembers(owner, "lamp", [
      { productId: "lamp-brass" },
      { productId: "lamp-steel" },
    ]);
    const share = await groups.grantShare(owner, {
      groupKey: "lamp",
      targetTenantId: target,
      targetProductId: "lamp-eu",
    });
    await groups.acceptShare(target, share.id);

    for (const [tenantId, productId] of [
      [owner, "lamp-steel"],
      [target, "lamp-eu"],
    ] as const) {
      const byId = new Map((await groups.sharedReviews(tenantId, productId)).map((i) => [i.id, i]));
      expect(byId.get(employeeId)).toMatchObject({
        insiderLabel: "Employee of this brand",
        incentiveDisclosed: false,
      });
      expect(byId.get(affiliatedId)).toMatchObject({
        insiderLabel: "Affiliated with this brand",
        incentiveDisclosed: true,
      });
      expect(byId.get(plainId)).toMatchObject({ insiderLabel: null, incentiveDisclosed: false });
    }
  });

  it("FTC 16 CFR 465.5: shows the free-product disclosure on shared sibling and cross-store reviews", async () => {
    const { id: owner } = await w.tenant("free-owner.myshopify.com");
    const { id: target } = await w.tenant("free-target.myshopify.com");
    const freeId = await seedReview(owner, "kit-small", 5, {
      incentive: { kind: "free_product", disclosed: true },
    });
    const couponId = await seedReview(owner, "kit-small", 4, {
      incentive: { kind: "coupon", disclosed: true },
    });
    const plainId = await seedReview(owner, "kit-large", 3);
    await groups.upsertGroup(owner, { groupKey: "kit", scope: "bundle", title: "Kit" });
    await groups.addMembers(owner, "kit", [
      { productId: "kit-small", role: "bundle_component" },
      { productId: "kit-large", role: "bundle_component" },
    ]);
    const share = await groups.grantShare(owner, {
      groupKey: "kit",
      targetTenantId: target,
      targetProductId: "kit-eu",
    });
    await groups.acceptShare(target, share.id);

    for (const [tenantId, productId] of [
      [owner, "kit-large"],
      [target, "kit-eu"],
    ] as const) {
      const byId = new Map((await groups.sharedReviews(tenantId, productId)).map((i) => [i.id, i]));
      expect(byId.get(freeId)).toMatchObject({
        incentiveDisclosed: true,
        incentiveDisclosure: "Received free product in exchange for an honest review",
      });
      expect(byId.get(couponId)).toMatchObject({
        incentiveDisclosed: true,
        incentiveDisclosure: "Incentivized review",
      });
      expect(byId.get(plainId)).toMatchObject({
        incentiveDisclosed: false,
        incentiveDisclosure: null,
      });
      expect(Object.keys(byId.get(freeId)!)).not.toContain("incentive");
    }
  });

  it("enforces FORCE ROW LEVEL SECURITY for a NOBYPASSRLS role: only the share target reads, nobody else writes", async () => {
    const { id: a } = await w.tenant("rls-owner.myshopify.com");
    const { id: b } = await w.tenant("rls-target.myshopify.com");
    const { id: c } = await w.tenant("rls-stranger.myshopify.com");
    await seedReview(a, "owner-shared", 5);
    await seedReview(a, "owner-private", 2);
    await groups.upsertGroup(a, { groupKey: "shared", scope: "regional_store", title: "Shared" });
    await groups.addMembers(a, "shared", [{ productId: "owner-shared" }]);
    await groups.upsertGroup(a, { groupKey: "private", scope: "sku_family", title: "Private" });
    await groups.addMembers(a, "private", [{ productId: "owner-private" }]);
    const granted = await groups.grantShare(a, {
      groupKey: "shared",
      targetTenantId: b,
      targetProductId: "target-1",
    });
    await groups.acceptShare(b, granted.id);

    const role = "reviews_product_groups_rls_tester";
    const client = await w.pool.connect();
    try {
      await client.query(`
        do $$
        begin
          if not exists (select 1 from pg_roles where rolname = '${role}') then
            create role ${role} nosuperuser nocreatedb nocreaterole nobypassrls;
          end if;
        end $$;
      `);
      await client.query(`grant usage on schema public to ${role}`);
      await client.query(
        `grant select, insert, update, delete on
           product_review_group, product_review_group_member, product_review_group_share
         to ${role}`,
      );
      await client.query(
        `grant select on review, review_revision, tenant, product_rating_summary to ${role}`,
      );
      await client.query(
        `grant execute on function public.shared_readable_products(),
           public.product_feeding_groups(uuid, text),
           public.fetch_product_group_rollup(uuid, text),
           public.fetch_shared_product_reviews(uuid, text, int, int)
         to ${role}`,
      );

      async function asTenant<T>(tenantId: string, fn: () => Promise<T>): Promise<T> {
        await client.query("begin");
        try {
          await client.query(`set local role ${role}`);
          await client.query("select set_config('app.workspace_id', $1, true)", [tenantId]);
          return await fn();
        } finally {
          await client.query("rollback");
        }
      }
      const count = async (sql: string) => Number((await client.query(sql)).rows.length);

      await asTenant(c, async () => {
        expect(await count("select * from product_review_group")).toBe(0);
        expect(await count("select * from product_review_group_member")).toBe(0);
        expect(await count("select * from product_review_group_share")).toBe(0);
        expect(await queryProductGroupRollup(client, c, "target-1")).toMatchObject({
          rollup: { publishedCount: 0 },
          groupIds: [],
        });
        expect(
          (await client.query("update product_review_group set title = 'pwned'")).rowCount,
        ).toBe(0);
        expect((await client.query("delete from product_review_group_member")).rowCount).toBe(0);
        expect((await client.query("delete from product_review_group_share")).rowCount).toBe(0);
      });
      await asTenant(c, async () => {
        await expect(
          client.query(
            `insert into product_review_group_member (tenant_id, group_id, product_id, created_at)
             select tenant_id, id, 'injected', now() from product_review_group`,
          ),
        ).resolves.toMatchObject({ rowCount: 0 });
      });

      await asTenant(b, async () => {
        const shares = await client.query<{ target_tenant_id: string }>(
          "select * from product_review_group_share",
        );
        expect(shares.rows.map((r) => r.target_tenant_id)).toEqual([b]);
        const visibleGroups = await client.query<{ group_key: string }>(
          "select group_key from product_review_group",
        );
        expect(visibleGroups.rows.map((r) => r.group_key)).toEqual(["shared"]);
        const members = await client.query<{ product_id: string }>(
          "select product_id from product_review_group_member",
        );
        expect(members.rows.map((r) => r.product_id)).toEqual(["owner-shared"]);

        const { rollup, groupIds } = await queryProductGroupRollup(client, b, "target-1");
        expect(rollup).toMatchObject({
          publishedCount: 1,
          groupKeys: ["shared"],
          includesCrossStoreShares: true,
        });
        expect(groupIds).toHaveLength(1);
        const page = await querySharedProductReviews(client, b, "target-1");
        expect(page.groupIds).toEqual(groupIds);
        expect(page.reviews.map((i) => [i.sourceProductId, i.isCrossStoreShare])).toEqual([
          ["owner-shared", true],
        ]);

        expect(
          (await client.query("update product_review_group set title = 'pwned'")).rowCount,
        ).toBe(0);
        expect(
          (await client.query("update product_review_group_member set role = 'primary'")).rowCount,
        ).toBe(0);
        expect((await client.query("delete from product_review_group_member")).rowCount).toBe(0);
        expect((await client.query("delete from product_review_group_share")).rowCount).toBe(0);
        await expect(
          client.query("update product_review_group_share set target_product_id = 'other'"),
        ).rejects.toMatchObject({ code: "42501" });
      });

      await asTenant(b, async () => {
        await expect(
          client.query(
            `insert into product_review_group_share
               (owner_tenant_id, group_id, target_tenant_id, target_product_id, created_at)
             select tenant_id, id, $1, 'forged', now() from product_review_group where tenant_id = $2`,
            [b, a],
          ),
        ).rejects.toMatchObject({ code: "42501" });
      });
      await asTenant(b, async () => {
        await expect(
          client.query(
            `insert into product_review_group_member (tenant_id, group_id, product_id, created_at)
             select tenant_id, id, 'injected', now() from product_review_group`,
          ),
        ).rejects.toMatchObject({ code: "42501" });
      });
      await asTenant(c, async () => {
        await expect(
          client.query(
            `insert into product_review_group (tenant_id, group_key, scope, title, created_at, updated_at)
             values ($1, 'forged', 'bundle', 'Forged', now(), now())`,
            [a],
          ),
        ).rejects.toMatchObject({ code: "42501" });
      });
    } finally {
      client.release();
    }

    const owner = await groups.listGroups(a);
    expect(owner.map((g) => [g.groupKey, g.title, g.productIds])).toEqual([
      ["private", "Private", ["owner-private"]],
      ["shared", "Shared", ["owner-shared"]],
    ]);
  });

  it("runs the rollup well within the storefront latency budget", async () => {
    const { id: t } = await w.tenant();
    await groups.upsertGroup(t, { groupKey: "perf", scope: "sku_family", title: "Perf" });
    const members = Array.from({ length: 25 }, (_, i) => ({ productId: `perf-${i}` }));
    await groups.addMembers(t, "perf", members);
    for (let i = 0; i < 10; i++) await seedReview(t, `perf-${i % 25}`, (i % 5) + 1);

    await groups.rollup(t, "perf-0");
    let best = Number.POSITIVE_INFINITY;
    for (let i = 0; i < 5; i++) {
      const started = performance.now();
      await withTenantTransaction(w.pool, t, (db) => queryProductGroupRollup(db, t, "perf-0"));
      best = Math.min(best, performance.now() - started);
    }
    expect(best).toBeLessThan(50);
    expect((await groups.rollup(t, "perf-0")).publishedCount).toBe(10);
  });

  it("refuses malformed tenant ids and product ids", async () => {
    await expect(groups.rollup("not-a-uuid", "p")).rejects.toMatchObject({ code: "not_found" });
    const { id: t } = await w.tenant();
    await expect(groups.rollup(t, "bad id")).rejects.toMatchObject({ code: "invalid_command" });
  });
});
