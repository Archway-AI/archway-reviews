import { beforeAll, afterAll, it, expect, describe } from "vitest";
import {
  createWorld,
  DAY,
  moderator,
  lead,
  agent,
  reviewInput,
  type World,
} from "../support/world.ts";
import { createAdminModerationHandler } from "../../src/api/admin-moderation.ts";
import { createPublicReads } from "../../src/service/public-reads.ts";
import { reviewFollowUp } from "../../src/service/review-follow-up.ts";
import { randomUUID } from "node:crypto";
import { isRecord } from "../../src/domain/policy.ts";
import type { Actor } from "../../src/domain/actor.ts";

describe("Operator follow-up", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());
  async function fixture() {
    const { id } = await w.tenant();
    const submit = async () =>
      (
        await w.core.submitReview(
          id,
          reviewInput({
            subject: { kind: "product", productId: "mug" },
            order: { orderId: randomUUID(), lineItemId: "one" },
          }),
        )
      ).reviewId;
    const review = await submit();
    await w.core.decide(id, review, { action: "publish", revision: 1 }, lead, randomUUID());
    return { id, review, submit };
  }
  const write = {
    version: 0,
    tags: ["shipping", "fit"],
    note: "Private check with support",
    assignment: "claim",
    escalated: true,
  };
  const call = (id: string, actor: Actor, path: string, edit?: unknown) =>
    createAdminModerationHandler({
      pool: w.pool,
      core: w.core,
      clock: w.clock,
      requests: {} as never,
      authenticate: async () => ({ tenantId: id, actor }),
    })(
      new Request(
        "https://localhost/v1/admin" + (path.startsWith("/moderation/") ? "" : "/reviews") + path,
        edit === undefined ? {} : { method: "POST", body: JSON.stringify(edit) },
      ),
    );
  it("protects operator-only content, gates releases and scrubs notes immediately", async () => {
    const { id, review, submit } = await fixture();
    const other = (await w.tenant()).id;
    const route = "/" + review + "/follow-up";
    expect((await call(other, lead, route)).status).toBe(404);
    expect((await call(other, lead, route, write)).status).toBe(404);
    expect((await call(id, moderator, "/" + (await submit()) + "/follow-up", write)).status).toBe(
      404,
    );
    for (const actor of [agent, { ...moderator, role: "viewer" }]) {
      expect((await call(id, actor, route)).status).toBe(403);
      expect((await call(id, actor, route, write)).status).toBe(403);
    }
    const saved = await call(id, moderator, route, write);
    expect(saved.headers.get("cache-control")).toBe("no-store");
    expect(await saved.json()).toMatchObject({
      version: 1,
      mine: true,
      owner: moderator.id,
      tags: ["fit", "shipping"],
      note: write.note,
    });
    const teammate = { ...moderator, id: "teammate" };
    expect(await (await call(id, teammate, route)).json()).toMatchObject({
      mine: false,
      canRelease: false,
      note: write.note,
    });
    expect(
      (await call(id, teammate, route, { ...write, version: 1, assignment: "release" })).status,
    ).toBe(403);
    expect((await call(id, lead, route, { ...write, version: 1 })).status).toBe(409);
    for (const path of [
      "",
      "/" + review,
      "/" + review + "/timeline",
      "/" + review + "/replies",
      "?export=ratings",
    ]) {
      const response = await call(id, lead, path);
      expect(response.status).toBe(200);
      expect(await response.text()).not.toContain(write.note);
    }
    expect(
      JSON.stringify(await createPublicReads(w.pool).productPage(id, "mug", {})),
    ).not.toContain(write.note);
    const updated = await (
      await call(id, lead, route, {
        ...write,
        version: 1,
        assignment: "release",
        note: "",
        tags: [],
        escalated: false,
      })
    ).json();
    expect(updated).toMatchObject({ owner: null, version: 2, note: "", escalated: false });
    expect(updated).toMatchObject({ history: [expect.anything(), expect.anything()] });
    expect(JSON.stringify(updated)).not.toContain(write.note);
    expect((await call(id, moderator, route, { ...write, version: 2 })).status).toBe(200);
    await w.core.eraseReview(id, review);
    expect(
      (await w.pool.query("select 1 from review_follow_up where tenant_id=$1", [id])).rowCount,
    ).toBe(0);
    expect((await call(id, lead, route)).status).toBe(404);
    expect((await call(id, lead, route, write)).status).toBe(404);
  });
  it.each(["shopify", "commerce"] as const)(
    "keeps pending escalations blind and versioned on %s",
    async (host) => {
      const { id } = await w.core.createTenant({
        host,
        shopKey: "queue-" + randomUUID() + ".myshopify.com",
      });
      const other = (await w.tenant()).id;
      const { reviewId } = await w.core.submitReview(id, reviewInput());
      const item = "/moderation/items/" + reviewId;
      const path = item + "/escalation";
      const cmd = { revision: 1, version: 0, escalated: true };
      const before = await (await call(id, moderator, item)).json();
      if (!isRecord(before)) throw new Error("Missing moderation item");
      expect(before.escalation).toEqual({ version: 0, escalated: false });
      expect((await call(other, lead, path, cmd)).status).toBe(404);
      for (const actor of [agent, { ...moderator, role: "viewer" }]) {
        expect((await call(id, actor, path, cmd)).status).toBe(403);
        expect(await (await call(id, actor, item)).json()).not.toHaveProperty("escalation");
      }
      for (const bad of [
        { rating: 3 },
        { note: "private" },
        { revision: 0 },
        { version: -1 },
        { escalated: 1 },
      ]) {
        expect((await call(id, lead, path, { ...cmd, ...bad })).status).toBe(400);
      }
      expect((await call(id, lead, path, { ...cmd, revision: 2 })).status).toBe(409);
      w.clock.advance(DAY);
      const results = await Promise.all(
        [moderator, lead].map((actor) => call(id, actor, path, cmd)),
      );
      expect(results.map((r) => r.status).toSorted()).toEqual([200, 409]);
      const saved = { version: 1, escalated: true };
      expect(await results.find((r) => r.ok)!.json()).toEqual(saved);
      const queue = await (await call(id, lead, "/moderation/queue")).json();
      expect(queue).toEqual([{ ...before, escalation: saved }]);
      expect(JSON.stringify(queue)).not.toMatch(/rating|owner|history|note|tags/i);
      expect((await call(id, lead, "/" + reviewId + "/follow-up")).status).toBe(404);
      expect(await (await call(id, moderator, path, { ...cmd, version: 1 })).json()).toEqual(saved);
      const clear = { ...cmd, version: 1, escalated: false };
      expect(await (await call(id, moderator, path, clear)).json()).toEqual({
        version: 2,
        escalated: false,
      });
      expect((await call(id, lead, path, cmd)).status).toBe(409);
      expect((await call(id, lead, path, { ...cmd, version: 2 })).status).toBe(200);
      w.clock.advance(13 * DAY - 1);
      expect(await w.core.sweepDeadlines(id)).toEqual([]);
      w.clock.advance(1);
      expect(await w.core.sweepDeadlines(id)).toMatchObject([
        { reviewId, actor: { kind: "rule", rule: "deadline" } },
      ]);
      expect((await call(id, lead, path, { ...clear, version: 3 })).status).toBe(404);
      const team = await (await call(id, lead, "/" + reviewId + "/follow-up")).json();
      expect(team).toMatchObject({
        version: 3,
        escalated: true,
        history: [
          { changes: ["Escalated"] },
          { changes: ["Cleared escalation"] },
          { changes: ["Escalated"] },
        ],
      });
      await w.core.eraseReview(id, reviewId);
      expect((await call(id, lead, path, cmd)).status).toBe(404);
    },
  );
  it.runIf(process.env.REVIEWS_QUEUE_BENCH === "1")(
    "measures a bounded queue with and without escalation status",
    async () => {
      const { id, submit } = await fixture();
      for (let i = 0; i < 200; i++) {
        const review = await submit();
        if (i % 2 === 0) {
          const response = await call(id, lead, "/moderation/items/" + review + "/escalation", {
            revision: 1,
            version: 0,
            escalated: true,
          });
          expect(response.status).toBe(200);
        }
      }
      for (const limit of [1, 50, 200]) {
        const plain: number[] = [];
        const team: number[] = [];
        const cpu = process.cpuUsage();
        for (let i = -2; i < 101; i++) {
          for (const include of i % 2 === 0 ? [false, true] : [true, false]) {
            const start = performance.now();
            const queue = await w.core.moderationQueue(id, limit, include);
            const elapsed = performance.now() - start;
            if (i >= 0) (include ? team : plain).push(elapsed);
            expect(queue).toHaveLength(limit);
            expect(queue.every((item) => Boolean(item.escalation) === include)).toBe(true);
            if (include && limit === 200)
              expect(queue.filter((item) => item.escalation?.escalated)).toHaveLength(100);
          }
        }
        console.log(
          JSON.stringify({
            operation: "pending-escalation",
            limit,
            plain,
            team,
            cpu: process.cpuUsage(cpu),
            rssKiB: process.memoryUsage.rss() / 1024,
          }),
        );
      }
    },
    120_000,
  );
  it("serializes simultaneous claims and keeps mine scoped to the signed actor", async () => {
    const { id, review } = await fixture();
    const route = "/" + review + "/follow-up";
    const second = { ...moderator, id: "other" };
    const results = await Promise.all(
      [moderator, second].map((actor) => call(id, actor, route, write)),
    );
    expect(results.map((x) => x.status).toSorted()).toEqual([200, 409]);
    const win = results[0]!.status === 200 ? moderator : second;
    const count = async (actor: Actor, query: string) =>
      ((await (await call(id, actor, "?" + query)).json()) as { total: number }).total;
    expect(await count(win, "assignment=mine&escalation=open&tag=shipping")).toBe(1);
    expect(await count(lead, "assignment=mine&operatorId=" + win.id)).toBe(0);
    expect(await count(lead, "assignment=assigned")).toBe(1);
    expect(await count(lead, "assignment=unassigned")).toBe(0);
    expect(await count(lead, "escalation=none")).toBe(0);
    const value = await reviewFollowUp(w.pool, id, win, review, w.clock.now(), {
      ...write,
      version: 1,
    });
    expect(value.version).toBe(1);
  });
  it("previews every page, respects exclusions and refuses stale approval without partial changes", async () => {
    const { id, review, submit } = await fixture();
    for (let i = 0; i < 26; i++) {
      const current = await submit();
      await w.core.decide(id, current, { action: "publish", revision: 1 }, lead, randomUUID());
    }
    const path = "/bulk/follow-up?state=published&productId=mug";
    const batch = { action: "add_tag", tag: "fragile", exclude: [review] };
    const post = async (body: unknown) => call(id, lead, path, body);
    const preview = (await (await post(batch)).json()) as { selection: string };
    expect(preview).toMatchObject({ matched: 27, excluded: 1, changes: 26, applied: false });
    expect((await call(id, moderator, path, batch)).status).toBe(403);
    expect((await call(id, agent, path, batch)).status).toBe(403);
    for (const query of [
      "&bogus=1",
      "&offset=1",
      "&limit=1",
      "&operatorId=lead",
      "&export=ratings",
    ]) {
      expect((await call(id, lead, path + query, batch)).status).toBe(400);
    }
    expect((await post({ ...batch, exclude: [randomUUID()] })).status).toBe(409);
    expect((await post({ ...batch, action: "publish" })).status).toBe(400);
    expect((await post({ ...batch, tag: "bad tag" })).status).toBe(400);
    expect((await post({ ...batch, tag: "other", confirm: preview.selection })).status).toBe(409);
    const other = (await w.core.listDecidedReviews(id, { limit: 30 })).items.find(
      (x) => x.id !== review,
    )!;
    const route = "/" + other.id + "/follow-up";
    await call(id, moderator, route, write);
    expect((await post({ ...batch, confirm: preview.selection })).status).toBe(409);
    expect((await w.core.listDecidedReviews(id, { tag: "fragile" })).total).toBe(0);
    const ready = (await (await post(batch)).json()) as { selection: string };
    const apply = { ...batch, confirm: ready.selection };
    expect(await (await post(apply)).json()).toMatchObject({ applied: true, changes: 26 });
    expect((await post(apply)).status).toBe(409);
    expect((await w.core.listDecidedReviews(id, { tag: "fragile" })).total).toBe(26);
    expect(await (await call(id, lead, route)).json()).toMatchObject({
      tags: ["fit", "fragile", "shipping"],
      note: write.note,
      owner: moderator.id,
      escalated: true,
      version: 2,
    });
    expect(await (await call(id, lead, "/" + review + "/follow-up")).json()).toMatchObject({
      tags: [],
      version: 0,
    });
    expect(await (await post(batch)).json()).toMatchObject({ changes: 0 });
    const clear = { action: "resolve", exclude: [] };
    const proposed = (await (await post(clear)).json()) as { selection: string };
    expect(await (await post({ ...clear, confirm: proposed.selection })).json()).toMatchObject({
      changes: 1,
      applied: true,
    });
    expect((await w.core.listDecidedReviews(id, { escalation: "open" })).total).toBe(0);
  });
  it("includes untouched reviews in unassigned and rejects malformed changes and filters", async () => {
    const { id, review } = await fixture();
    expect(
      await (await call(id, lead, "?assignment=unassigned&escalation=none")).json(),
    ).toMatchObject({ total: 1 });
    for (const patch of [
      { version: -1 },
      { owner: "admin" },
      { note: "x".repeat(2001) },
      { note: "bad\u0000" },
      { note: "bad\u0085" },
      { note: "bad\ud800" },
      { tags: ["duplicate", "duplicate"] },
      { tags: ["a@b.com"] },
      { tags: ["1"] },
      { assignment: "admin" },
      { escalated: 1 },
    ]) {
      expect(
        (await call(id, lead, "/" + review + "/follow-up", { ...write, ...patch })).status,
      ).toBe(400);
    }
    for (const query of [
      "tag=invalid%20tag",
      "tag=a&tag=b",
      "assignment=person",
      "escalation=bad",
    ]) {
      expect((await call(id, lead, "?" + query)).status).toBe(400);
    }
  });
});
