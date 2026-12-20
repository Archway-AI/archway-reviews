import { describe, expect, it, vi } from "vitest";
import { createAdminProfileHandler } from "../../src/api/admin-profile.ts";
import { createProductGroupsHandler } from "../../src/api/product-groups.ts";
import type { Actor } from "../../src/domain/actor.ts";
import { resolveEntitlements } from "../../src/domain/billing.ts";
import { changesLiveCheckoutCro } from "../../src/domain/reviews-profile.ts";
import { agent, lead } from "../support/world.ts";

const APP = "https://reviews.example.org";
const tenantId = "33333333-3333-4333-8333-333333333333";
const as = (actor: Actor) => async () => ({ tenantId, actor });
const request = () => new Request(`${APP}/v1/admin/product-groups/incoming-shares`);
const block = (enabled: boolean) => ({ id: "b1", slot: "s", order: 0, enabled, block: {} });
const cro = (blocks: unknown[], experiments: unknown[] = []) => ({ blocks, experiments }) as never;
const apply = () =>
  new Request(`${APP}/v1/admin/profile/apply`, {
    method: "POST",
    body: JSON.stringify({ proposal: {}, expectedVersion: 1, planHash: "a".repeat(64) }),
  });

describe("incoming product group shares", () => {
  it("are visible to people only", async () => {
    const listIncomingShares = vi.fn(async () => [{ ownerTenantId: "other", groupId: "g" }]);
    const handler = (actor: Actor) =>
      createProductGroupsHandler({
        pool: {} as never,
        productGroups: { listIncomingShares } as never,
        authenticate: as(actor),
      });
    expect((await handler(agent)(request())).status).toBe(403);
    expect(listIncomingShares).not.toHaveBeenCalled();
    expect((await handler(lead)(request())).status).toBe(200);
  });
});

describe("legacy profile apply and Checkout CRO", () => {
  it("treats only live CRO additions and changes as needing the capability", () => {
    expect(changesLiveCheckoutCro(cro([]), cro([block(true)]))).toBe(true);
    expect(changesLiveCheckoutCro(cro([block(true)]), cro([block(false)]))).toBe(false);
    expect(changesLiveCheckoutCro(cro([block(true)]), cro([block(true)]))).toBe(false);
    expect(
      changesLiveCheckoutCro(
        cro([]),
        cro([], [{ experimentId: "e", status: "running", winnerVariantKey: null }]),
      ),
    ).toBe(true);
    expect(
      changesLiveCheckoutCro(
        cro([]),
        cro([], [{ experimentId: "e", status: "draft", winnerVariantKey: null }]),
      ),
    ).toBe(false);
  });

  it("refuses a plan without checkoutCro that turns CRO on", async () => {
    const applyProfile = vi.fn(async () => ({ version: 2, changed: true }));
    const handler = (desiredBlocks: unknown[]) =>
      createAdminProfileHandler({
        core: {
          exportProfile: async () => ({ profile: { checkoutCro: cro([]) } }),
          planProfile: async () => ({ desired: { checkoutCro: cro(desiredBlocks) } }),
          applyProfile,
        } as never,
        authenticate: as(lead),
        getEntitlements: async () => resolveEntitlements({ planTier: "starter", status: "active" }),
      });
    const refused = await handler([block(true)])(apply());
    expect(refused.status).toBe(402);
    expect(await refused.json()).toMatchObject({ error: "plan_upgrade_required" });
    expect(applyProfile).not.toHaveBeenCalled();
    expect((await handler([block(false)])(apply())).status).toBe(200);
  });
});
