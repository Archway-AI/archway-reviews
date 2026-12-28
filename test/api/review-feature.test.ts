import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAdminModerationHandler } from "../../src/api/admin-moderation.ts";
import { createPublicReadHandler } from "../../src/api/public-read.ts";
import type { Actor } from "../../src/domain/actor.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createReviewCore, type ReviewCore } from "../../src/service/review-core.ts";
import { reviewsAppPool } from "../support/db.ts";
import { agent, createWorld, lead, moderator, reviewInput, type World } from "../support/world.ts";

let world: World;
let pool: Awaited<ReturnType<typeof reviewsAppPool>>;
let core: ReviewCore;

beforeAll(async () => {
  world = await createWorld();
  pool = await reviewsAppPool(world.pool);
  core = createReviewCore({
    pool,
    clock: world.clock,
    keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
  });
});
afterAll(async () => {
  await pool.end();
  await world.close();
});

function feature(
  tenantId: string,
  reviewId: string,
  actor: Actor | null = lead,
  shadowMode = false,
) {
  const admin = createAdminModerationHandler({
    pool,
    clock: world.clock,
    shadowMode,
    core,
    requests: { healthCard: () => Promise.reject(new Error("not used")) },
    authenticate: async () => (actor ? { tenantId, actor } : null),
  });
  const url = `https://reviews.example/v1/admin/reviews/${reviewId}/feature`;
  return (body?: unknown) =>
    admin(
      body === undefined
        ? new Request(url)
        : new Request(url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
    );
}

async function result(request: Promise<Response>, status: number) {
  const response = await request;
  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return response.json();
}

interface Selection {
  generation: string;
  revision: number;
  version: number;
  featured: boolean;
}

async function unselected(request: Promise<Response>, revision = 1) {
  const state = (await result(request, 200)) as Selection;
  expect(state).toEqual({
    generation: expect.stringMatching(/^(0|[1-9][0-9]*)$/),
    revision,
    version: expect.any(Number),
    featured: false,
  });
  expect(BigInt(state.generation)).toBeLessThanOrEqual(9223372036854775807n);
  expect(Number.isSafeInteger(state.version) && state.version >= 0).toBe(true);
  return state;
}

async function publish(tenantId: string, rating = 1) {
  const { reviewId } = await world.core.submitReview(
    tenantId,
    reviewInput({
      content: { body: `Tea mug ${rating}`, rating },
      order: { orderId: `order-${rating}`, lineItemId: `line-${rating}` },
    }),
  );
  await world.decide(tenantId, reviewId, { action: "publish" }, lead, `publish-${rating}`);
  return reviewId;
}

async function featuredIds(publicKey: string) {
  const read = createPublicReadHandler({ pool });
  const request = new Request(`https://reviews.example/v1/${publicKey}/featured-reviews`);
  const selection = (await result(read(request), 200)) as {
    selection: string;
    reviews: { id: string }[];
  };
  expect(selection.selection).toBe("merchant");
  return selection.reviews.map((review) => review.id);
}

async function hidden(call: ReturnType<typeof feature>) {
  for (const body of [undefined, { generation: "1", revision: 1, version: 0, featured: true }]) {
    expect(await result(call(body), 404)).toEqual({ error: "not_found" });
  }
}

describe.each(["shopify", "commerce"] as const)("%s store selection", (host) => {
  const tenant = (name: string) =>
    world.core.createTenant({ host, shopKey: `feature-${name}-${host}.example` });

  it("keeps one- and five-star reviews in the complete list and headline rating", async () => {
    const { id, publicKey } = await tenant("ratings");
    const low = await publish(id, 1);
    const high = await publish(id, 5);
    const read = createPublicReadHandler({ pool });
    const page = async () => {
      const url = `https://reviews.example/v1/${publicKey}/products/prod-1/reviews`;
      const response = await read(new Request(url));
      expect(response.status).toBe(200);
      return response.json();
    };
    const before = await page();
    expect(before).toMatchObject({
      summary: { count: 2, average: 3, histogram: { "1": 1, "2": 0, "3": 0, "4": 0, "5": 1 } },
      reviews: expect.arrayContaining([
        expect.objectContaining({ id: low, rating: 1 }),
        expect.objectContaining({ id: high, rating: 5 }),
      ]),
    });
    const jobs = await world.core.outbox(id);
    for (const reviewId of [low, high]) {
      const call = feature(id, reviewId);
      const initial = await unselected(call());
      const pick = { ...initial, featured: true };
      const selected = { ...pick, version: initial.version + 1 };
      expect(await result(call(pick), 200)).toEqual(selected);
      expect(await result(call(), 200)).toEqual(selected);
      expect(await page()).toEqual(before);
    }
    expect(await world.core.outbox(id)).toEqual(jobs);
  });

  it("admits one concurrent change and never reapplies an old selection", async () => {
    const { id } = await tenant("race");
    const call = feature(id, await publish(id));
    const initial = await unselected(call());
    expect(await result(call(initial), 200)).toEqual(initial);
    const pick = { ...initial, featured: true };
    const selected = { ...pick, version: initial.version + 1 };
    const responses = await Promise.all([call(pick), call(pick)]);
    expect(responses.map((r) => r.status).toSorted()).toEqual([200, 409]);
    expect(await responses.find((r) => r.ok)!.json()).toEqual(selected);
    expect(await result(call(selected), 200)).toEqual(selected);
    await result(call(pick), 409);
    const remove = { ...selected, featured: false };
    const cleared = { ...remove, version: selected.version + 1 };
    expect(await result(call(remove), 200)).toEqual(cleared);
    await result(call(remove), 409);
    await result(call(pick), 409);
    expect(await result(call(), 200)).toEqual(cleared);
  });

  it("requires the right tenant and a signed-in lead for both operations", async () => {
    const { id } = await tenant("owner");
    const reviewId = await publish(id);
    const initial = await unselected(feature(id, reviewId)());
    for (const actor of [null, agent, moderator]) {
      const call = feature(id, reviewId, actor);
      const status = actor ? 403 : 401;
      await result(call(), status);
      await result(call({ ...initial, featured: true }), status);
    }
    await hidden(feature((await tenant("other")).id, reviewId));
    const shadow = feature(id, reviewId, lead, true);
    expect(await result(shadow(), 200)).toEqual(initial);
    await result(shadow({ ...initial, featured: true }), 403);
    expect(await result(feature(id, reviewId)(), 200)).toEqual(initial);
  });

  it("rejects malformed fields and cannot use selection to publish or moderate", async () => {
    const { id } = await tenant("invalid");
    const { reviewId } = await world.core.submitReview(id, reviewInput());
    const call = feature(id, reviewId);
    await hidden(call);
    await world.decide(id, reviewId, { action: "publish" }, lead, "approve");
    const initial = await unselected(call());
    const pick = { ...initial, featured: true };
    const { generation, version } = initial;
    for (const invalid of [
      null,
      [pick],
      { revision: 1, version, featured: true },
      { generation, revision: 1, version },
      { generation, revision: 1, featured: true },
      { generation, version, featured: true },
      { ...pick, generation: 1 },
      { ...pick, generation: "01" },
      { ...pick, generation: "-1" },
      { ...pick, generation: "9223372036854775808" },
      { ...pick, featured: "true" },
      { ...pick, version: -1 },
      { ...pick, version: Number.MAX_SAFE_INTEGER + 1 },
      { ...pick, revision: 0 },
      { ...pick, revision: 1.5 },
      { ...pick, rating: 5 },
      { ...pick, action: "publish" },
      { ...pick, tenantId: id },
    ]) {
      expect(await result(call(invalid), 400)).toMatchObject({ error: "invalid_command" });
    }
    expect(await result(call(), 200)).toEqual(initial);
  });

  it.each([true, false])(
    "invalidates commands when the same revision returns after withdrawal (featured %s)",
    async (featured) => {
      const { id, publicKey } = await tenant(`withdrawal-${featured}`);
      const reviewId = await publish(id);
      const call = feature(id, reviewId);
      const initial = await unselected(call());
      const pick = { ...initial, featured: true };
      const prior = featured ? ((await result(call(pick), 200)) as Selection) : initial;
      expect(await featuredIds(publicKey)).toEqual(featured ? [reviewId] : []);
      const withdrawn = await world.decide(
        id,
        reviewId,
        { action: "unpublish", reason: "unrelated", evidence: { kind: "span", quote: "Tea" } },
        lead,
        "withdraw",
      );
      await hidden(call);
      expect(await featuredIds(publicKey)).toEqual([]);
      await world.decide(
        id,
        reviewId,
        { action: "revert", decisionId: withdrawn.id },
        lead,
        "undo",
      );
      expect(await featuredIds(publicKey)).toEqual([]);
      const restored = await unselected(call());
      expect(restored.version).toBeGreaterThan(prior.version);
      await result(call(pick), 409);
      await result(call(prior), 409);
      expect(await result(call(), 200)).toEqual(restored);
    },
  );

  it("keeps the approved revision during an edit and clears it on replacement and erasure", async () => {
    const { id, publicKey } = await tenant("edit");
    const reviewId = await publish(id);
    const call = feature(id, reviewId);
    const initial = await unselected(call());
    const selected = (await result(call({ ...initial, featured: true }), 200)) as Selection;
    await world.core.submitRevision(id, reviewId, { body: "A newer mug", rating: 5 });
    expect(await result(call(), 200)).toEqual(selected);
    expect(await featuredIds(publicKey)).toEqual([reviewId]);
    await result(call({ ...selected, revision: 2 }), 409);
    await world.decide(id, reviewId, { action: "publish" }, lead, "replace");
    expect(await featuredIds(publicKey)).toEqual([]);
    const replaced = await unselected(call(), 2);
    expect(replaced.version).toBeGreaterThan(selected.version);
    await result(call({ ...selected, version: replaced.version }), 409);
    const pick = { ...replaced, featured: true };
    expect(await result(call(pick), 200)).toEqual({ ...pick, version: pick.version + 1 });
    expect(await featuredIds(publicKey)).toEqual([reviewId]);
    await world.core.eraseReview(id, reviewId);
    await hidden(call);
    expect(await featuredIds(publicKey)).toEqual([]);
  });

  it("never blocks erasure when a selection counter is exhausted", async () => {
    const { id } = await tenant("max-version");
    const reviewId = await publish(id);
    const call = feature(id, reviewId);
    const initial = await unselected(call());
    await result(call({ ...initial, featured: true }), 200);
    await world.pool.query(
      "update review set feature_version=2147483646 where tenant_id=$1 and id=$2",
      [id, reviewId],
    );
    await result(call({ ...initial, featured: true, version: 2147483646 }), 400);
    const terminal = { ...initial, version: 2147483647 };
    expect(await result(call({ ...initial, version: 2147483646 }), 200)).toEqual(terminal);
    expect(await result(call(), 200)).toEqual(terminal);
    await result(call({ ...terminal, featured: true }), 400);
    await world.core.eraseReview(id, reviewId);
    await hidden(call);
    const { rows } = await world.pool.query(
      "select featured_revision, featured_by, featured_at, featured_generation from review where tenant_id=$1 and id=$2",
      [id, reviewId],
    );
    expect(rows).toEqual([
      { featured_revision: null, featured_by: null, featured_at: null, featured_generation: null },
    ]);
  });

  it("hides both operations when only the host install is disabled", async () => {
    const { id } = await tenant("disabled-host");
    const reviewId = await publish(id);
    const call = feature(id, reviewId);
    const initial = await unselected(call());
    await world.pool.query(
      `insert into host_install (tenant_id, host, shop_domain, installed_at, updated_at)
         select id, host, shop_key, now(), now() from tenant where id = $1`,
      [id],
    );
    await world.pool.query(
      "update host_install set install_state = 'uninstalled', uninstalled_at = now() where tenant_id = $1",
      [id],
    );
    const tenantState = await world.pool.query(
      "select lifecycle_generation, uninstalled_at from tenant where id = $1",
      [id],
    );
    const { lifecycle_generation, uninstalled_at } = tenantState.rows[0]!;
    expect(uninstalled_at).toBeNull();
    expect(lifecycle_generation).not.toBe(initial.generation);
    const write = await call({ ...initial, generation: lifecycle_generation, featured: true });
    const read = await call();
    expect([write.status, read.status]).toEqual([404, 404]);
  });

  it("refuses an inactive store and never restores a previous installation's selection", async () => {
    const { id } = await tenant("inactive");
    const call = feature(id, await publish(id));
    const initial = await unselected(call());
    const pick = { ...initial, featured: true };
    expect(await result(call(pick), 200)).toEqual({ ...pick, version: pick.version + 1 });
    await world.pool.query("update tenant set uninstalled_at = now() where id = $1", [id]);
    for (const body of [undefined, { ...initial, version: pick.version + 1 }]) {
      expect(await result(call(body), 409)).toEqual({
        error: "illegal_transition",
        detail: { reason: "tenant_inactive" },
      });
    }
    await world.pool.query("update tenant set uninstalled_at = null where id = $1", [id]);
    const fresh = await unselected(call());
    expect(BigInt(fresh.generation)).toBeGreaterThan(BigInt(initial.generation));
    // Isolate the installation check even if the version changed during uninstall.
    const stale = { ...fresh, generation: initial.generation };
    await result(call(stale), 409);
    await result(call({ ...stale, featured: true }), 409);
    expect(await result(call(), 200)).toEqual(fresh);
    const reselect = { ...fresh, featured: true };
    expect(await result(call(reselect), 200)).toEqual({ ...reselect, version: fresh.version + 1 });
  });
});
