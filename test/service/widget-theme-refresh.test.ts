import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  REVIEWS_CONFIG_SCHEMA_ID,
  REVIEWS_CONFIG_SCHEMA_VERSION,
} from "../../src/domain/config-v1.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { DEFAULT_WIDGET_THEME } from "../../src/domain/widget-theme.ts";
import { createReviewsConfigService } from "../../src/service/config-v1.ts";
import { createRatingSyncService } from "../../src/service/rating-sync.ts";
import { createWorld, lead, reviewInput, type World } from "../support/world.ts";

describe("a widget theme change refreshes storefront widgets through the outbox", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  async function shopWithReviews() {
    const t = await w.tenant();
    const publish = async (productId: string, n: number) => {
      const { reviewId } = await w.core.submitReview(
        t.id,
        reviewInput({ subject: { kind: "product", productId } }),
      );
      await w.decide(t.id, reviewId, { action: "publish" }, lead, `${productId}-${n}`);
      return reviewId;
    };
    await publish("mug", 1);
    w.clock.advance(60_000);
    const newestMug = await publish("mug", 2);
    const kettle = await publish("kettle", 1);
    // Neither a pending review nor a store review makes a product widget.
    await w.core.submitReview(
      t.id,
      reviewInput({ subject: { kind: "product", productId: "pot" } }),
    );
    const store = await w.core.submitReview(t.id, reviewInput({ subject: { kind: "store" } }));
    await w.decide(t.id, store.reviewId, { action: "publish" }, lead, "store-1");
    // Close the publish jobs so only the theme's jobs are open.
    const open = await w.core.outbox(t.id, { open: true });
    await w.core.markOutboxDone(
      t.id,
      open.map((job) => job.id),
    );
    return { t, newestMug, kettle };
  }

  async function applyWidgets(tenantId: string, widgets: Record<string, unknown>) {
    const current = await w.core.exportProfile(tenantId);
    const proposal = {
      schemaVersion: current.profile.schemaVersion,
      widgets: { ...current.profile.widgets, ...widgets },
    };
    const plan = await w.core.planProfile(tenantId, proposal);
    await w.core.applyProfile(
      tenantId,
      proposal,
      { tenantId, baseVersion: current.version, planHash: plan.planHash },
      lead,
    );
  }

  const themeJobs = async (tenantId: string) =>
    (await w.core.outbox(tenantId, { open: true })).filter((job) => job.cause === "widget_theme");

  it("enqueues a metafield rewrite and a cache refresh for each product with a published review", async () => {
    const { t, newestMug, kettle } = await shopWithReviews();
    await applyWidgets(t.id, { theme: { ...DEFAULT_WIDGET_THEME, starStyle: "trustpilot" } });

    const jobs = await themeJobs(t.id);
    expect(
      jobs
        .map((job) => [job.productId, job.kind, job.reviewId])
        .toSorted((a, b) => `${a[0]}${a[1]}`.localeCompare(`${b[0]}${b[1]}`)),
    ).toEqual([
      ["kettle", "purge_cdn", kettle],
      ["kettle", "revalidate_storefront", kettle],
      ["kettle", "rewrite_widget_metafield", kettle],
      ["mug", "purge_cdn", newestMug],
      ["mug", "revalidate_storefront", newestMug],
      ["mug", "rewrite_widget_metafield", newestMug],
    ]);
    expect(jobs.find((job) => job.kind === "purge_cdn")?.payload.surrogateKeys).toEqual([
      expect.stringMatching(/^product:(mug|kettle)$/),
    ]);
  });

  it("keeps one open job per product and kind across repeat saves, and enqueues again once they drain", async () => {
    const { t } = await shopWithReviews();
    const perProductKind = async () =>
      (await themeJobs(t.id)).map((job) => `${job.productId}:${job.kind}`).toSorted();
    const once = [
      "kettle:purge_cdn",
      "kettle:revalidate_storefront",
      "kettle:rewrite_widget_metafield",
      "mug:purge_cdn",
      "mug:revalidate_storefront",
      "mug:rewrite_widget_metafield",
    ];

    await applyWidgets(t.id, { theme: { ...DEFAULT_WIDGET_THEME, starStyle: "trustpilot" } });
    await applyWidgets(t.id, { theme: { ...DEFAULT_WIDGET_THEME, accentColor: "#0F766E" } });
    expect(await perProductKind()).toEqual(once);

    const drained = await themeJobs(t.id);
    await w.core.markOutboxDone(
      t.id,
      drained.map((job) => job.id),
    );
    expect(await themeJobs(t.id)).toEqual([]);

    await applyWidgets(t.id, { theme: { ...DEFAULT_WIDGET_THEME, layout: "cards" } });
    expect(await perProductKind()).toEqual(once);
  });

  it("enqueues nothing when the theme renders the same", async () => {
    const { t } = await shopWithReviews();
    await applyWidgets(t.id, { pageSize: 20 });
    // Writing out the defaults changes the stored profile but not what shoppers see.
    await applyWidgets(t.id, { theme: DEFAULT_WIDGET_THEME });
    expect(await themeJobs(t.id)).toEqual([]);
  });

  it("enqueues the refresh from a config v1 apply too", async () => {
    const { t } = await shopWithReviews();
    const configV1 = createReviewsConfigService({
      pool: w.pool,
      clock: w.clock,
      keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
    });
    const partial = {
      schema: REVIEWS_CONFIG_SCHEMA_ID,
      schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
      resources: { widgets: { theme: { layout: "cards" } } },
    };
    const plan = await configV1.diffConfigV1(t.id, partial);
    await configV1.applyConfigV1(t.id, lead, partial, {
      dryRun: false,
      expectedRevision: plan.base_revision,
      planHash: plan.plan_hash,
    });
    const rewrites = (await themeJobs(t.id)).filter(
      (job) => job.kind === "rewrite_widget_metafield",
    );
    expect(rewrites.map((job) => job.productId).toSorted()).toEqual(["kettle", "mug"]);
  });

  it("drains through the existing widget metafield writer", async () => {
    const { t } = await shopWithReviews();
    await applyWidgets(t.id, { theme: { ...DEFAULT_WIDGET_THEME, accentColor: "#0F766E" } });
    const written: string[] = [];
    const purged: string[] = [];
    const sync = createRatingSyncService({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      writeWidgetMetafield: async ({ productId }) => {
        written.push(productId);
        return true;
      },
      purgeCdn: async (keys) => {
        purged.push(...keys);
      },
    });
    await sync.drainOutbox(t.id);
    expect(written.toSorted()).toEqual(["kettle", "mug"]);
    expect(purged.toSorted()).toEqual(["product:kettle", "product:mug"]);
    expect((await themeJobs(t.id)).filter((job) => job.kind !== "revalidate_storefront")).toEqual(
      [],
    );
  });
});
