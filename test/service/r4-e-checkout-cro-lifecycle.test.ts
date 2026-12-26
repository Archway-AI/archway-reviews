// An uninstalled or redacting shop records no order attribution, refreshes no rollup and emits no
// conversion event, even when the order webhook or the rollup job started before the shop ended.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCheckoutCroService } from "../../src/service/checkout-cro.ts";
import { createWorld, lead, type World } from "../support/world.ts";

const pilotProfile = JSON.parse(
  readFileSync(
    join(import.meta.dirname, "..", "..", "examples", "magic-story-pilot.reviews-profile.json"),
    "utf8",
  ),
) as Record<string, unknown>;

describe("checkout CRO writes on an inactive shop", () => {
  let w: World;
  const events: unknown[] = [];
  let cro: ReturnType<typeof createCheckoutCroService>;
  beforeAll(async () => {
    w = await createWorld();
    cro = createCheckoutCroService({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      tenantSecret: () => "r4-e-checkout-signing-secret-32b",
      onEvent: (event) => {
        events.push(event);
      },
    });
  });
  afterAll(() => w.close());

  const uninstall = (tenantId: string) =>
    w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [tenantId, w.clock.now()]);
  const requestRedaction = (tenantId: string) =>
    w.pool.query("update tenant set uninstalled_at = $2, redact_requested_at = $2 where id = $1", [
      tenantId,
      w.clock.now(),
    ]);

  let shops = 0;
  /** A shop with one cart that was shown its experiment variant. */
  async function shopWithExposure() {
    const { id } = await w.core.createTenant({
      host: "commerce",
      shopKey: `r4-e-cro-${(shops += 1)}.example.com`,
    });
    const plan = await w.core.planProfile(id, pilotProfile);
    await w.core.applyProfile(id, pilotProfile, plan, lead);
    const cartToken = "r4-e-cart";
    const rendered = await cro.renderBlocks(id, {
      slot: "before_express_checkout",
      cartToken,
      cartLines: [],
      subtotal: 5000,
      currencyCode: "USD",
    });
    const experiment = rendered.meta.experiment;
    if (!experiment) throw new Error("Expected the pilot experiment");
    const order = (orderId: string) => ({
      orderId,
      cartToken,
      totalCents: 5000,
      currencyCode: "USD",
      checkoutExperiments: { [experiment.experimentId]: experiment.variantKey },
    });
    return { id, order };
  }

  const count = async (table: string, tenantId: string) =>
    (
      await w.pool.query<{ n: number }>(
        `select count(*)::int as n from ${table} where tenant_id = $1`,
        [tenantId],
      )
    ).rows[0]!.n;

  it("records an order and its rollup for an active shop", async () => {
    const { id, order } = await shopWithExposure();
    expect(await cro.recordOrderAttribution(id, order("active-1"))).toEqual({ recorded: 1 });
    expect(await cro.refreshDailyRollups(id)).toEqual({ upsertedRows: 1 });
  });

  describe.each([
    ["uninstalled", uninstall],
    ["redacting", requestRedaction],
  ])("a shop that is %s", (_, end) => {
    it("records no order attribution and emits no conversion event", async () => {
      const { id, order } = await shopWithExposure();
      await end(id);
      events.length = 0;

      expect(await cro.recordOrderAttribution(id, order("late-1"))).toEqual({ recorded: 0 });

      expect(await count("checkout_cro_order_attribution", id)).toBe(0);
      expect(events).toEqual([]);
    });

    it("refreshes no daily rollup", async () => {
      const { id, order } = await shopWithExposure();
      await cro.recordOrderAttribution(id, order("before-end"));
      await end(id);

      expect(await cro.refreshDailyRollups(id)).toEqual({ upsertedRows: 0 });
      expect(await cro.refreshDailyRollups(id, { fullBackfill: true })).toEqual({
        upsertedRows: 0,
      });

      expect(await count("checkout_cro_daily_rollup", id)).toBe(0);
    });
  });
});
