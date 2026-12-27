import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createReviewsAdminClient } from "../../apps/admin/src/client.ts";
import { createAdminModerationHandler } from "../../src/api/admin-moderation.ts";
import { createAdminAuthenticator } from "../../src/api/auth.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { signAdminS2SRequest } from "../../src/domain/s2s-auth.ts";
import { createReviewCore } from "../../src/service/review-core.ts";
import { productFit } from "../../src/store/fit-evidence.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, lead, reviewInput, type World } from "../support/world.ts";

let w: World;
let pool: Awaited<ReturnType<typeof reviewsAppPool>>;
let handle: ReturnType<typeof createAdminModerationHandler>;
const secret = randomUUID();
beforeAll(async () => {
  w = await createWorld();
  pool = await reviewsAppPool(w.pool);
  const clock = w.clock;
  handle = createAdminModerationHandler({
    pool,
    clock,
    core: createReviewCore({
      pool,
      clock,
      keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
    }),
    authenticate: createAdminAuthenticator({ clock, adminHmacSecret: secret }),
    requests: {
      async healthCard() {
        throw new Error("Unexpected request operation");
      },
    },
  });
});
afterAll(async () => {
  await pool.end();
  await w.close();
});

function person(tenantId: string, actorId: string, role: "lead" | "moderator" = "moderator") {
  return createReviewsAdminClient({
    baseUrl: "https://reviews.example.org",
    fetchImpl: async (input, init) => {
      const url = new URL(String(input));
      const timestamp = Math.floor(w.clock.now().getTime() / 1000);
      const nonce = randomUUID();
      const signature = signAdminS2SRequest({
        secret,
        timestamp,
        nonce,
        tenantId,
        actorId,
        actorKind: "person",
        role,
        method: init?.method ?? "GET",
        pathnameAndQuery: url.pathname + url.search,
        rawBody: typeof init?.body === "string" ? init.body : "",
      });
      return handle(
        new Request(input, {
          ...init,
          headers: {
            "content-type": "application/json",
            "x-archway-tenant": tenantId,
            "x-archway-actor": actorId,
            "x-archway-actor-kind": "person",
            "x-archway-role": role,
            "x-archway-timestamp": String(timestamp),
            "x-archway-nonce": nonce,
            "x-archway-admin-signature": signature,
          },
        }),
      );
    },
  });
}

async function fixture(host: "shopify" | "commerce") {
  const { id } = await w.core.createTenant({ host, shopKey: randomUUID() + ".example.org" });
  const { reviewId } = await w.core.submitReview(id, reviewInput());
  await w.decide(
    id,
    reviewId,
    {
      action: "reject",
      reason: "fake",
      evidence: { kind: "note", text: "Synthetic duplicate review." },
    },
    lead,
    randomUUID(),
  );
  return {
    id,
    reviewId,
    owner: person(id, "first-operator"),
    colleague: person(id, "second-operator"),
  };
}

const fields = { tags: ["delivery"], note: "Check the parcel reference" };
const queue = { assignment: "unassigned", escalation: "open" } as const;
const claim = { ...fields, assignment: "claim", escalated: false } as const;
const handoff = { ...fields, assignment: "release", escalated: true } as const;

it.each(["shopify", "commerce"] as const)(
  "hands off a decided review privately on %s",
  async (host) => {
    const { id, reviewId, owner, colleague } = await fixture(host);
    const other = person((await w.tenant()).id, "first-operator");
    const supervisor = person(id, "supervisor", "lead");
    const outbox = await w.core.outbox(id, { open: true });
    const review = await owner.getDecidedReview(reviewId);
    await owner.saveReviewFollowUp(reviewId, { ...claim, version: 0 });
    const edit = { ...handoff, version: 1 };
    await expect(other.saveReviewFollowUp(reviewId, edit)).rejects.toMatchObject({ status: 404 });
    await expect(colleague.saveReviewFollowUp(reviewId, edit)).rejects.toMatchObject({
      status: 403,
    });
    const targeted = { ...edit, owner: "second-operator" };
    await expect(supervisor.saveReviewFollowUp(reviewId, targeted)).rejects.toMatchObject({
      status: 400,
    });
    expect((await colleague.listDecidedReviews(queue)).total).toBe(0);

    const result = await owner.saveReviewFollowUp(reviewId, edit);
    expect(result).toMatchObject({ ...fields, owner: null, escalated: true, version: 2 });
    expect(result.history[0]).toMatchObject({
      by: "first-operator",
      changes: ["Released", "Escalated"],
    });
    await expect(owner.saveReviewFollowUp(reviewId, edit)).rejects.toMatchObject({ status: 409 });
    const page = await colleague.listDecidedReviews(queue);
    expect(page).toMatchObject({
      total: 1,
      items: [{ id: reviewId, followUp: { assigned: false, escalated: true } }],
    });
    expect(page.items[0]?.followUp).toEqual({
      assigned: false,
      escalated: true,
      tags: fields.tags,
    });
    expect(JSON.stringify(page)).not.toContain(fields.note);
    expect(JSON.stringify(page)).not.toContain("first-operator");
    expect((await other.listDecidedReviews(queue)).total).toBe(0);
    expect(await colleague.getReviewFollowUp(reviewId)).toMatchObject({
      ...fields,
      owner: null,
      version: 2,
    });
    const accepted = await colleague.saveReviewFollowUp(reviewId, {
      ...claim,
      version: 2,
      escalated: true,
    });
    expect(accepted).toMatchObject({ ...fields, owner: "second-operator", mine: true, version: 3 });
    expect((await colleague.listDecidedReviews(queue)).total).toBe(0);
    await expect(
      owner.saveReviewFollowUp(reviewId, { ...claim, version: 2 }),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      owner.saveReviewFollowUp(reviewId, { ...handoff, version: 3 }),
    ).rejects.toMatchObject({ status: 403 });
    expect((await supervisor.getReviewFollowUp(reviewId)).canRelease).toBe(true);
    // A moderator session cannot act on release rights from an earlier lead session.
    await expect(
      person(id, "supervisor").saveReviewFollowUp(reviewId, { ...handoff, version: 3 }),
    ).rejects.toMatchObject({ status: 403 });
    expect(await supervisor.saveReviewFollowUp(reviewId, { ...handoff, version: 3 })).toMatchObject(
      {
        ...fields,
        owner: null,
        escalated: true,
        version: 4,
      },
    );
    const persisted = await withTenantTransaction(pool, id, (db) =>
      db.query(
        "select version, owner_id, escalated, tags, note from review_follow_up where tenant_id=$1 and review_id=$2",
        [id, reviewId],
      ),
    );
    expect(persisted.rows).toEqual([{ ...fields, version: 4, owner_id: null, escalated: true }]);
    expect(await owner.getDecidedReview(reviewId)).toEqual(review);
    expect(await w.core.outbox(id, { open: true })).toEqual(outbox);
  },
);

it.each(["shopify", "commerce"] as const)(
  "claims the cited published revision without replacing the team draft on %s",
  async (host) => {
    const { id } = await w.core.createTenant({ host, shopKey: randomUUID() + ".example.org" });
    const first = person(id, "analyst"),
      second = person(id, "reviewer");
    const productId = "boots",
      variantId = "gid://shopify/ProductVariant/123";
    const { reviewId } = await w.core.submitReview(
      id,
      reviewInput({
        subject: { kind: "product", productId, variantId },
        language: "en",
        content: { rating: 5, body: "Runs narrow in the front." },
      }),
    );
    await w.decide(id, reviewId, { action: "publish" }, lead, randomUUID());
    const evidence = await withTenantTransaction(pool, id, (db) =>
      productFit(db, id, productId, variantId, w.clock.now(), "merchant"),
    );
    expect(evidence.current.citations[0]).toMatchObject({
      reviewId,
      revision: 1,
      signal: "narrow",
    });
    const citation = { productId, variantId, revision: evidence.current.citations[0]!.revision };
    const cmd = { version: 1, assignment: "claim", citation } as const;
    await first.saveReviewFollowUp(reviewId, {
      ...fields,
      assignment: "keep",
      escalated: true,
      version: 0,
    });
    const other = person((await w.tenant()).id, "analyst");
    await expect(other.saveReviewFollowUp(reviewId, cmd)).rejects.toMatchObject({ status: 404 });
    for (const bad of [
      { ...cmd, ...fields },
      { ...cmd, owner: "other" },
      { ...cmd, citation: { ...citation, revision: 0 } },
      { ...cmd, citation: { ...citation, quote: "do not store" } },
    ]) {
      await expect(first.saveReviewFollowUp(reviewId, bad)).rejects.toMatchObject({ status: 400 });
    }
    for (const changed of [
      { ...citation, variantId: "blue" },
      { ...citation, productId: "wrong" },
      { ...citation, revision: 2 },
    ]) {
      await expect(
        first.saveReviewFollowUp(reviewId, { ...cmd, citation: changed }),
      ).rejects.toMatchObject({ status: 409 });
    }
    await w.core.submitRevision(id, reviewId, {
      body: "My toes have plenty of room. My order reference is XYZ-100.",
      rating: 1,
    });
    const outbox = await w.core.outbox(id, { open: true });
    const claims = await Promise.allSettled(
      [first, second].map((client) => client.saveReviewFollowUp(reviewId, cmd)),
    );
    expect(claims.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(claims.find((result) => result.status === "rejected")).toMatchObject({
      reason: { status: 409 },
    });
    const winner = claims[0]!.status === "fulfilled" ? first : second;
    const saved = await winner.getReviewFollowUp(reviewId);
    expect(saved).toMatchObject({ ...fields, version: 2, escalated: true, mine: true });
    expect(saved.history[0]?.changes).toEqual(["Claimed"]);
    expect(await w.core.outbox(id, { open: true })).toEqual(outbox);
    await winner.saveReviewFollowUp(reviewId, { ...handoff, version: 2 });
    await expect(winner.saveReviewFollowUp(reviewId, cmd)).rejects.toMatchObject({ status: 409 });
    await w.decide(id, reviewId, { action: "publish" }, lead, randomUUID());
    await expect(first.saveReviewFollowUp(reviewId, { ...cmd, version: 3 })).rejects.toMatchObject({
      status: 409,
    });
    await w.decide(
      id,
      reviewId,
      {
        action: "unpublish",
        reason: "personal_info",
        evidence: { kind: "span", quote: "My order reference is XYZ-100" },
      },
      lead,
      randomUUID(),
    );
    await expect(
      first.saveReviewFollowUp(reviewId, {
        ...cmd,
        version: 3,
        citation: { productId, revision: 2 },
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(await first.getReviewFollowUp(reviewId)).toMatchObject({
      ...fields,
      version: 3,
      owner: null,
    });
  },
);

it.runIf(process.env.REVIEWS_QUEUE_BENCH === "1").each(["shopify", "commerce"] as const)(
  "compares citation and ordinary follow-up claims on %s",
  async (host) => {
    const { id } = await w.core.createTenant({ host, shopKey: randomUUID() + ".example.org" });
    const productId = "boots";
    const { reviewId } = await w.core.submitReview(
      id,
      reviewInput({
        subject: { kind: "product", productId },
        language: "en",
        content: { rating: 2, body: "The toe box is narrow." },
      }),
    );
    await w.decide(id, reviewId, { action: "publish" }, lead, randomUUID());
    const operator = person(id, "fit-operator");
    const citation = { productId, revision: 1 };
    const ordinary: number[] = [],
      cited: number[] = [];
    const cpu = process.cpuUsage();
    const outbox = await w.core.outbox(id, { open: true });
    let version = 0;
    for (let round = -3; round < 101; round++) {
      for (const scoped of round % 2 === 0 ? [true, false] : [false, true]) {
        const edit = scoped
          ? { assignment: "claim" as const, version, citation }
          : { ...claim, version };
        const started = performance.now();
        const result = await operator.saveReviewFollowUp(reviewId, edit);
        const elapsed = performance.now() - started;
        expect(result).toMatchObject({ mine: true, version: ++version });
        if (round >= 0) (scoped ? cited : ordinary).push(elapsed);
        const released = await operator.saveReviewFollowUp(reviewId, {
          ...handoff,
          version,
          escalated: false,
        });
        expect(released).toMatchObject({ owner: null, version: ++version });
      }
    }
    expect(await w.core.outbox(id, { open: true })).toEqual(outbox);
    console.log(
      JSON.stringify({
        operation: "fit-claim",
        host,
        cited,
        ordinary,
        cpu: process.cpuUsage(cpu),
        rssKiB: process.memoryUsage.rss() / 1024,
      }),
    );
  },
  120000,
);
it.runIf(process.env.REVIEWS_QUEUE_BENCH === "1")(
  "compares one save with separate release and escalation",
  async () => {
    const { reviewId, owner, colleague } = await fixture("commerce");
    const single: number[] = [],
      separate: number[] = [];
    let version = 0;
    const cpu = process.cpuUsage();
    for (let i = -2; i < 101; i++) {
      for (const split of i % 2 === 0 ? [false, true] : [true, false]) {
        await owner.saveReviewFollowUp(reviewId, { ...claim, version: version++ });
        const start = performance.now();
        if (split)
          await owner.saveReviewFollowUp(reviewId, {
            ...handoff,
            version: version++,
            escalated: false,
          });
        const receipt = await owner.saveReviewFollowUp(reviewId, {
          ...handoff,
          version: version++,
          assignment: split ? "keep" : "release",
        });
        const elapsed = performance.now() - start;
        expect(receipt).toMatchObject({ ...fields, owner: null, escalated: true, version });
        expect((await colleague.listDecidedReviews(queue)).total).toBe(1);
        if (i >= 0) (split ? separate : single).push(elapsed);
      }
    }
    console.log(
      JSON.stringify({
        operation: "team-handoff",
        single,
        separate,
        cpu: process.cpuUsage(cpu),
        rssKiB: process.memoryUsage.rss() / 1024,
      }),
    );
  },
  120_000,
);
