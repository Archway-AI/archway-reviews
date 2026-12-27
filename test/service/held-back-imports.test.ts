// A review that the old app kept off its pages stays offline here until a person publishes it, and
// a person's decision here outweighs what the old app says later.
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { CanonicalReviewRecord } from "../../src/domain/canonical-migration.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createCanonicalImportService } from "../../src/service/canonical-import.ts";
import { createImportService } from "../../src/service/importers.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { insertSanitizedMedia } from "../../src/store/requests.ts";
import { createWorld, DAY, lead, type World } from "../support/world.ts";

const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
const LEAKS = "The lid leaks when it boils.";
const RATTLES = "The lid leaks and rattles.";

describe("a review that the old app held back", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  let command = 0;
  const decide = (tenantId: string, reviewId: string, input: Parameters<World["decide"]>[2]) =>
    w.decide(tenantId, reviewId, input, lead, `held-${++command}`);
  const reject = {
    action: "reject",
    reason: "unrelated",
    evidence: { kind: "span", quote: "lid leaks" },
  } as const;

  /** Each call is a newer record of the same review. */
  let day = 0;
  const record = (overrides: Partial<CanonicalReviewRecord>): CanonicalReviewRecord => {
    const at = new Date(w.clock.now().getTime() + ++day * 1000).toISOString();
    return {
      contract_version: "archway.migration.v1",
      entity_type: "review",
      source_system: "okendo",
      external_id: "rev_1",
      source_updated_at: at,
      source_created_at: "2024-03-05T10:00:00Z",
      is_deleted: false,
      product_external_id: "101",
      product_name: "Copper Kettle",
      reviewer_display_name: "Maya W.",
      reviewer_email: "maya@example.com",
      rating: 2,
      title: "Leaks",
      body: LEAKS,
      status: "approved",
      sentiment: null,
      verified_buyer: false,
      tags_json: null,
      payload_json: null,
      ...overrides,
    };
  };
  const send = (tenantId: string, records: readonly CanonicalReviewRecord[]) =>
    createCanonicalImportService({
      pool: w.pool,
      clock: w.clock,
      keyring,
    }).importCanonicalNdjson(tenantId, {
      ndjson: records.map((r) => JSON.stringify(r)).join("\n"),
    });
  const source = (tenantId: string, overrides: Partial<CanonicalReviewRecord>) =>
    send(tenantId, [record(overrides)]);

  const importer = () =>
    createImportService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      resolveProductId: () => "101",
      verifyOrderMatch: async () => false,
    });

  const file = (tenantId: string, status: string) =>
    importer().importJudgemeCsv(
      tenantId,
      [
        "title,body,rating,review_date,reviewer_name,reviewer_email,product_id,curated",
        `Leaks,${LEAKS},2,2024-03-05 10:00:00 UTC,Maya,maya@example.com,101,${status}`,
      ].join("\n"),
    );

  /** The same review in Okendo's own file, under the ID that its records use. */
  const okendoFile = (tenantId: string, status: string, end = "") =>
    importer().importOkendoCsv(
      tenantId,
      [
        "reviewId,productId,name,title,body,rating,dateCreated,status",
        `rev_1,101,Maya,Leaks,${LEAKS},2,2024-03-05T10:00:00Z,${status}`,
      ].join("\n") + end,
    );

  /** What the store shows and what waits, for the one review of the tenant. */
  const review = async (tenantId: string) => {
    const { rows } = await w.pool.query<{ id: string; state: string; live: string | null }>(
      `select r.id, r.state::text, case when r.state = 'published' then v.body end as live
       from review r left join review_revision v
         on v.review_id = r.id and v.n = r.published_revision
       where r.tenant_id = $1`,
      [tenantId],
    );
    expect(rows).toHaveLength(1);
    const { id, state, live } = rows[0]!;
    const waiting = (await w.core.moderationQueue(tenantId)).map((item) => ({
      body: item.review.pending.body,
      heldBackAs: item.review.heldBackAs ?? null,
      published: item.published?.body ?? null,
    }));
    return { id, state, live, waiting };
  };

  /** Alerts are due before the deadline, so they are read on day 13. */
  async function sweepAfterTwentyDays(tenantId: string) {
    w.clock.advance(13 * DAY);
    const alerts = await w.core.sweepModerationAlerts(tenantId);
    w.clock.advance(7 * DAY);
    return { alerts: alerts.length, published: (await w.core.sweepDeadlines(tenantId)).length };
  }

  it.each([
    ["spam", "hidden"],
    ["deleted", "hidden"],
    ["removed", "hidden"],
    ["rejected", "rejected"],
    ["declined", "rejected"],
    ["archived", "archived"],
  ])("from a file, marked %s, waits for a person and not for the deadline", async (status, as) => {
    const { id: tenantId } = await w.tenant();
    await file(tenantId, status);

    expect(await sweepAfterTwentyDays(tenantId)).toEqual({ alerts: 0, published: 0 });
    const held = await review(tenantId);
    expect(held).toMatchObject({
      state: "pending",
      waiting: [{ body: LEAKS, heldBackAs: as, published: null }],
    });

    await decide(tenantId, held.id, { action: "publish" });
    expect(await review(tenantId)).toMatchObject({ state: "published", live: LEAKS, waiting: [] });
  });

  it.each([
    ["spam", "hidden"],
    ["unpublished", "hidden"],
    ["declined", "rejected"],
    ["archived", "archived"],
  ])("from a canonical record, marked %s, does the same", async (status, heldBackAs) => {
    const { id: tenantId } = await w.tenant();
    await source(tenantId, { status });

    expect(await sweepAfterTwentyDays(tenantId)).toEqual({ alerts: 0, published: 0 });
    expect(await review(tenantId)).toMatchObject({
      state: "pending",
      waiting: [{ body: LEAKS, heldBackAs, published: null }],
    });
  });

  it("goes back to waiting for a person when a rejection here is undone", async () => {
    const { id: tenantId } = await w.tenant();
    await source(tenantId, { status: "rejected" });
    const { id } = await review(tenantId);
    const rejected = await decide(tenantId, id, reject);
    await decide(tenantId, id, { action: "revert", decisionId: rejected.id });

    expect(await sweepAfterTwentyDays(tenantId)).toEqual({ alerts: 0, published: 0 });
    expect(await review(tenantId)).toMatchObject({
      state: "pending",
      waiting: [{ heldBackAs: "rejected" }],
    });
  });

  it("waits for a person once a later file says that the old app rejected it", async () => {
    const { id: tenantId } = await w.tenant();
    await file(tenantId, "pending");
    await file(tenantId, "rejected");

    expect(await sweepAfterTwentyDays(tenantId)).toEqual({ alerts: 0, published: 0 });
    expect(await review(tenantId)).toMatchObject({ waiting: [{ heldBackAs: "rejected" }] });
  });

  it.each([
    ["called spam", { status: "spam" }],
    ["deleted", { is_deleted: true }],
  ])("waits for a person when the old app %s it before the undo here", async (_, later) => {
    const { id: tenantId } = await w.tenant();
    await source(tenantId, { status: "pending" });
    const { id } = await review(tenantId);
    const rejected = await decide(tenantId, id, reject);
    await source(tenantId, later);
    await decide(tenantId, id, { action: "revert", decisionId: rejected.id });

    expect(await sweepAfterTwentyDays(tenantId)).toEqual({ alerts: 0, published: 0 });
    expect(await review(tenantId)).toMatchObject({
      state: "pending",
      waiting: [{ heldBackAs: "hidden" }],
    });
  });

  it("keeps waiting when a newer record does not give a status", async () => {
    const { id: tenantId } = await w.tenant();
    await source(tenantId, { status: "spam" });
    await source(tenantId, { status: null, body: RATTLES });

    expect(await review(tenantId)).toMatchObject({
      state: "pending",
      waiting: [{ body: RATTLES, heldBackAs: "hidden" }],
    });
  });

  it("stays offline on an edit even when auto_publish_clean is enabled", async () => {
    const { id: tenantId } = await w.tenant();
    const current = (await w.core.activePolicy(tenantId)).config;
    await w.core.publishPolicy(tenantId, { ...current, auto_publish_clean: true }, lead);
    await source(tenantId, { status: "rejected" });
    const { id } = await review(tenantId);

    await w.core.submitRevision(tenantId, id, { body: RATTLES, rating: 4 });

    expect(await review(tenantId)).toMatchObject({
      state: "pending",
      live: null,
      waiting: [{ body: RATTLES, heldBackAs: "rejected", published: null }],
    });
  });

  it("cannot be published with its mark, which a release before the mark would do", async () => {
    const { id: tenantId } = await w.tenant();
    await source(tenantId, { status: "spam" });

    await expect(
      w.pool.query(
        `update review set state = 'published', published_revision = current_revision,
           published_rating = 2 where tenant_id = $1`,
        [tenantId],
      ),
    ).rejects.toThrow("review_held_back_stays_offline");
  });

  it("comes after the reviews that fall due, and counts among those that wait", async () => {
    const { id: tenantId } = await w.tenant();
    await source(tenantId, { status: "rejected" });
    w.clock.advance(DAY);
    await source(tenantId, { external_id: "rev_2", status: "pending", body: RATTLES });

    const queue = await w.core.moderationQueue(tenantId);
    expect(queue.map((item) => item.review.pending.body)).toEqual([RATTLES, LEAKS]);
  });

  it("goes offline with the source while nobody has decided here", async () => {
    const { id: tenantId } = await w.tenant();
    await source(tenantId, {});
    await source(tenantId, { status: "rejected" });
    expect(await review(tenantId)).toMatchObject({
      state: "pending",
      waiting: [{ heldBackAs: "rejected", published: null }],
    });
  });

  it.each([
    ["spam", "hidden"],
    ["hidden", "hidden"],
    ["archived", "archived"],
    ["rejected", "rejected"],
  ] as const)(
    "stays offline when the old app calls it %s and later approved, until a person publishes it",
    async (status, heldBackAs) => {
      const { id: tenantId } = await w.tenant();
      await source(tenantId, { status });
      await source(tenantId, { status: "approved", body: RATTLES });

      expect(await sweepAfterTwentyDays(tenantId)).toEqual({ alerts: 0, published: 0 });
      const held = await review(tenantId);
      expect(held).toMatchObject({
        state: "pending",
        live: null,
        waiting: [{ body: RATTLES, heldBackAs }],
      });

      await decide(tenantId, held.id, { action: "publish" });
      expect(await review(tenantId)).toMatchObject({
        state: "published",
        live: RATTLES,
        waiting: [],
      });
    },
  );

  it("goes live once the old app approves a review that only waited there", async () => {
    const { id: tenantId } = await w.tenant();
    await source(tenantId, { status: "pending" });
    await source(tenantId, { status: "approved" });

    expect(await review(tenantId)).toMatchObject({ state: "published", live: LEAKS, waiting: [] });
  });

  it("follows the source after the deadline published it, for no person decided", async () => {
    const { id: tenantId } = await w.tenant();
    await source(tenantId, { status: "pending" });
    expect(await sweepAfterTwentyDays(tenantId)).toEqual({ alerts: 1, published: 1 });

    await source(tenantId, { status: "rejected" });
    expect(await review(tenantId)).toMatchObject({
      state: "pending",
      waiting: [{ heldBackAs: "rejected" }],
    });
  });

  it("is found again when an earlier import had stored it out of sight", async () => {
    const { id: tenantId } = await w.tenant();
    await source(tenantId, { status: "rejected" });
    const { id } = await review(tenantId);
    await w.pool.query(
      "update review set state = 'rejected', held_back_as = null where tenant_id = $1",
      [tenantId],
    );
    const { id: decidedTenant } = await w.tenant();
    await source(decidedTenant, { status: "pending" });
    await decide(decidedTenant, (await review(decidedTenant)).id, reject);

    await w.pool.query(readFileSync("migrations/0035_held_back_reviews.sql", "utf8"));

    expect(await review(tenantId)).toMatchObject({
      id,
      state: "pending",
      waiting: [{ heldBackAs: "rejected" }],
    });
    expect(await review(decidedTenant)).toMatchObject({ state: "rejected", waiting: [] });
  });

  it("stays published here when a person published it and the old app rejects it later", async () => {
    const { id: tenantId } = await w.tenant();
    await source(tenantId, { status: "pending" });
    await decide(tenantId, (await review(tenantId)).id, { action: "publish" });

    const summary = await source(tenantId, { status: "rejected", verified_buyer: true });

    expect(summary).toMatchObject({ accepted: 1, updated: 1, skippedDecided: 0 });
    expect(await review(tenantId)).toMatchObject({ state: "published", live: LEAKS, waiting: [] });
    const { rows } = await w.pool.query(
      `select published_count as count, verified_count as verified
       from store_rating_summary where tenant_id = $1`,
      [tenantId],
    );
    expect(rows).toEqual([{ count: 1, verified: 1 }]);
  });

  it("imports the old app's spam mark beside a published review whose photo waits", async () => {
    const { id: tenantId } = await w.tenant();
    await source(tenantId, { status: "pending" });
    const { id } = await review(tenantId);
    await decide(tenantId, id, { action: "publish" });
    await withTenantTransaction(w.pool, tenantId, (db) =>
      insertSanitizedMedia(db, {
        tenantId,
        reviewId: id,
        storageKey: `held/${id}.png`,
        mimeType: "image/png",
        byteLength: 1,
        sha256: "a".repeat(64),
        width: 1,
        height: 1,
        now: w.clock.now(),
      }),
    );

    const summary = await source(tenantId, { status: "spam" });

    expect(summary).toMatchObject({ accepted: 1, updated: 1 });
    expect(await review(tenantId)).toMatchObject({ state: "published", live: LEAKS });
    const queue = await w.core.moderationQueue(tenantId);
    expect(queue.map((item) => item.review.media?.map((m) => m.status))).toEqual([["pending"]]);
  });

  it.each([
    ["approved", null, 1, RATTLES],
    ["rejected", "rejected", 0, LEAKS],
  ])(
    "keeps the text a person published while a changed one, %s there, waits",
    async (status, heldBackAs, published, live) => {
      const { id: tenantId } = await w.tenant();
      await source(tenantId, { status: "pending" });
      await decide(tenantId, (await review(tenantId)).id, { action: "publish" });

      await source(tenantId, { status, body: RATTLES, rating: 1 });
      expect(await review(tenantId)).toMatchObject({
        state: "published",
        live: LEAKS,
        waiting: [{ body: RATTLES, heldBackAs, published: LEAKS }],
      });

      w.clock.advance(13 * DAY);
      expect(await w.core.sweepDeadlines(tenantId)).toEqual([]);
      expect(await sweepAfterTwentyDays(tenantId)).toMatchObject({ published });
      expect(await review(tenantId)).toMatchObject({ state: "published", live });
    },
  );

  it.each([
    ["", false],
    [", even when the same record comes again", true],
  ])("forgets the old app's mark once the changed text is rejected here%s", async (_, again) => {
    const { id: tenantId } = await w.tenant();
    await source(tenantId, { status: "pending" });
    const { id } = await review(tenantId);
    await decide(tenantId, id, { action: "publish" });
    await source(tenantId, { status: "rejected", body: RATTLES });
    await decide(tenantId, id, reject);

    if (again) await source(tenantId, { status: "rejected", body: RATTLES });
    expect(await review(tenantId)).toMatchObject({ live: LEAKS, waiting: [] });
    await w.core.submitRevision(tenantId, id, { body: "A new lid came. It holds.", rating: 4 });
    expect(await sweepAfterTwentyDays(tenantId)).toMatchObject({ published: 1 });
  });

  it.each(["reject", "unpublish"] as const)(
    "stays offline after a person's %s, whatever the old app says",
    async (action) => {
      const { id: tenantId } = await w.tenant();
      await source(tenantId, { status: action === "reject" ? "pending" : "approved" });
      const { id } = await review(tenantId);
      await decide(tenantId, id, { ...reject, action });
      const before = await review(tenantId);

      const summary = await source(tenantId, { status: "approved", body: RATTLES });

      expect(summary).toMatchObject({ accepted: 1, updated: 0, skippedDecided: 1 });
      expect(await review(tenantId)).toEqual(before);
      expect(await sweepAfterTwentyDays(tenantId)).toMatchObject({ published: 0 });
    },
  );

  const together = (tenantId: string, records: readonly CanonicalReviewRecord[]) =>
    send(tenantId, records);
  const oneByOne = async (tenantId: string, records: readonly CanonicalReviewRecord[]) => {
    for (const one of records) await send(tenantId, [one]);
  };
  it.each([
    ["one import", together],
    ["two imports", oneByOne],
  ])("ends the same after a deletion and a return there, in %s", async (_, run) => {
    const { id: rejectedHere } = await w.tenant();
    const { id: publishedHere } = await w.tenant();
    for (const tenantId of [rejectedHere, publishedHere]) {
      await source(tenantId, { status: "pending" });
      const { id } = await review(tenantId);
      await decide(tenantId, id, tenantId === rejectedHere ? reject : { action: "publish" });
      await run(tenantId, [record({ is_deleted: true }), record({ status: "approved" })]);
    }

    expect(await review(rejectedHere)).toMatchObject({ state: "rejected", waiting: [] });
    expect(await review(publishedHere)).toMatchObject({ state: "published", live: LEAKS });
  });

  it("sees a decision that is being saved while the import starts", async () => {
    const { id: tenantId } = await w.tenant();
    await source(tenantId, { status: "pending" });
    const { id } = await review(tenantId);
    const person = await w.pool.connect();
    let imported: ReturnType<typeof source>;
    try {
      await person.query("begin");
      const { rows } = await person.query(
        "select pg_backend_pid() as pid from review where id = $1 for update",
        [id],
      );
      imported = source(tenantId, { status: "rejected" });
      await vi.waitFor(async () => {
        const { rowCount } = await w.pool.query(
          "select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))",
          [rows[0].pid],
        );
        expect(rowCount).toBe(1);
      });
      await person.query(
        `insert into decision (tenant_id, review_id, revision_n, scope, action, actor_kind,
           actor_id, actor_role, state_before, state_after, command_id, at)
         values ($1, $2, 1, 'review', 'publish', 'person', 'lead-1', 'lead', 'pending',
           'published', 'held-in-flight', now())`,
        [tenantId, id],
      );
      await person.query(
        `update review set state = 'published', published_revision = 1, published_rating = 2,
           published_at = now() where id = $1`,
        [id],
      );
      await person.query("commit");
    } finally {
      person.release();
    }
    await imported;

    expect(await review(tenantId)).toMatchObject({ state: "published", live: LEAKS, waiting: [] });
  });

  it("lets a file wait for a decision without holding the store's rating count", async () => {
    const { id: tenantId } = await w.tenant();
    const row = (body: string, status: string) =>
      `Leaks,${body},2,2024-03-05 10:00:00 UTC,Maya,maya@example.com,101,${status}`;
    const send = (...rows: string[]) =>
      importer().importJudgemeCsv(
        tenantId,
        [
          "title,body,rating,review_date,reviewer_name,reviewer_email,product_id,curated",
          ...rows,
        ].join("\n"),
      );
    await send(row("Pours well.", "ok"), row(LEAKS, "pending"));
    const waiting = (await w.core.moderationQueue(tenantId))[0]!.review.id;

    const person = await w.pool.connect();
    let imported: ReturnType<typeof send>;
    try {
      await person.query("begin");
      const { rows } = await person.query(
        "select pg_backend_pid() as pid from review where id = $1 for update",
        [waiting],
      );
      imported = send(row("Heats fast.", "ok"), row(LEAKS, "spam"));
      await vi.waitFor(async () => {
        const { rowCount } = await w.pool.query(
          "select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))",
          [rows[0].pid],
        );
        expect(rowCount).toBe(1);
      });
      // A decision counts the rating next. If the import held that row, each would wait for the other.
      const count = await person.query(
        "select 1 from store_rating_summary where tenant_id = $1 for update nowait",
        [tenantId],
      );
      expect(count.rowCount).toBe(1);
      await person.query("commit");
    } finally {
      person.release(true);
    }
    expect(await imported).toMatchObject({ counts: { created: 1, merged: 1 } });
  });

  it.each([
    ["the deletion flag", { is_deleted: true }],
    ["the status removed", { status: "removed" }],
  ])("goes offline on %s there, even if a person published it here", async (_, gone) => {
    const { id: tenantId } = await w.tenant();
    await source(tenantId, { status: "pending" });
    await decide(tenantId, (await review(tenantId)).id, { action: "publish" });

    await source(tenantId, gone);

    expect(await review(tenantId)).toMatchObject({ state: "unpublished", live: null, waiting: [] });
  });

  it("goes offline on the status removed even if the record has no text any more", async () => {
    const { id: tenantId } = await w.tenant();
    await source(tenantId, {});

    const result = await source(tenantId, {
      status: "removed",
      title: null,
      body: "",
      rating: null,
    });

    expect(result).toMatchObject({ updated: 1, rejected: 0 });
    expect(await review(tenantId)).toMatchObject({ state: "unpublished", live: null });
  });

  it("is marked by the file it came from once that file has an empty line at its end", async () => {
    const { id: tenantId } = await w.tenant();
    await okendoFile(tenantId, "rejected");
    // What an import before the mark left behind.
    await w.pool.query("update review set held_back_as = null where tenant_id = $1", [tenantId]);

    await expect(okendoFile(tenantId, "rejected")).rejects.toThrow(
      "import_batch_already_completed",
    );
    expect((await review(tenantId)).waiting).toMatchObject([{ heldBackAs: null }]);

    await okendoFile(tenantId, "rejected", "\n\n");
    expect((await review(tenantId)).waiting).toMatchObject([{ heldBackAs: "rejected" }]);
  });

  it("still waits for a person when the old app deleted it and brings it back", async () => {
    const { id: tenantId } = await w.tenant();
    await source(tenantId, { status: "spam" });
    await source(tenantId, { is_deleted: true });
    expect(await review(tenantId)).toMatchObject({ state: "unpublished", waiting: [] });

    await source(tenantId, { status: null });

    expect(await sweepAfterTwentyDays(tenantId)).toEqual({ alerts: 0, published: 0 });
    const held = await review(tenantId);
    expect(held).toMatchObject({
      state: "pending",
      waiting: [{ body: LEAKS, heldBackAs: "hidden" }],
    });
    await decide(tenantId, held.id, { action: "publish" });
    expect(await review(tenantId)).toMatchObject({ state: "published", live: LEAKS });
  });

  it("still waits for a person when the old app called it spam, deleted it and brings it back as approved", async () => {
    const { id: tenantId } = await w.tenant();
    await source(tenantId, { status: "spam" });
    await source(tenantId, { is_deleted: true });
    await source(tenantId, { status: "approved" });

    expect(await review(tenantId)).toMatchObject({
      state: "pending",
      live: null,
      waiting: [{ body: LEAKS, heldBackAs: "hidden" }],
    });
  });

  it.each([
    ["already here", [{ status: "pending" }]],
    ["new here", []],
  ])(
    "still waits for a person when one record calls a review that is %s spam and deleted",
    async (_, before) => {
      const { id: tenantId } = await w.tenant();
      for (const earlier of before) await source(tenantId, earlier);
      await source(tenantId, { status: "spam", is_deleted: true });
      expect(await review(tenantId)).toMatchObject({ state: "unpublished", waiting: [] });

      await source(tenantId, { status: "approved" });

      expect(await review(tenantId)).toMatchObject({
        state: "pending",
        live: null,
        waiting: [{ body: LEAKS, heldBackAs: "hidden" }],
      });
    },
  );

  it("stores an emptied record that is spam and deleted, and still waits when it returns", async () => {
    const { id: tenantId } = await w.tenant();
    await source(tenantId, { status: "spam", is_deleted: true, rating: null, body: null });
    await source(tenantId, { status: "approved" });

    expect(await review(tenantId)).toMatchObject({ state: "pending", live: null });
  });

  it("goes live again when the old app deleted an approved review and brings it back", async () => {
    const { id: tenantId } = await w.tenant();
    await source(tenantId, {});
    await source(tenantId, { is_deleted: true });
    await source(tenantId, { status: "approved" });

    expect(await review(tenantId)).toMatchObject({ state: "published", live: LEAKS, waiting: [] });
  });

  describe("by a record that is older than the last change here", () => {
    /** The old app marks it as spam, then something happens here, then the record arrives. */
    const lateSpam = async (tenantId: string, change: () => Promise<unknown>) => {
      w.clock.advance(DAY);
      const spam = record({ status: "spam", source_updated_at: w.clock.now().toISOString() });
      w.clock.advance(DAY);
      await change();
      expect(await send(tenantId, [spam])).toMatchObject({ skippedStale: 1, updated: 0 });
    };

    it("waits for a person after a rejection here was undone", async () => {
      const { id: tenantId } = await w.tenant();
      await source(tenantId, { status: "pending" });
      await lateSpam(tenantId, async () => {
        const { id } = await review(tenantId);
        const rejected = await decide(tenantId, id, reject);
        await decide(tenantId, id, { action: "revert", decisionId: rejected.id });
      });

      expect(await sweepAfterTwentyDays(tenantId)).toEqual({ alerts: 0, published: 0 });
      expect(await review(tenantId)).toMatchObject({ waiting: [{ heldBackAs: "hidden" }] });
    });

    it("waits for a person after a file had brought it in", async () => {
      const { id: tenantId } = await w.tenant();
      await lateSpam(tenantId, () => okendoFile(tenantId, "pending"));

      expect(await sweepAfterTwentyDays(tenantId)).toEqual({ alerts: 0, published: 0 });
      expect(await review(tenantId)).toMatchObject({ waiting: [{ heldBackAs: "hidden" }] });
    });

    it("waits for a person after the customer edited it here", async () => {
      const { id: tenantId } = await w.tenant();
      await source(tenantId, { status: "pending" });
      await lateSpam(tenantId, async () =>
        w.core.submitRevision(tenantId, (await review(tenantId)).id, { body: RATTLES, rating: 2 }),
      );

      expect(await sweepAfterTwentyDays(tenantId)).toEqual({ alerts: 0, published: 0 });
      expect(await review(tenantId)).toMatchObject({
        waiting: [{ body: RATTLES, heldBackAs: "hidden" }],
      });
    });

    it("stays on the store when a person published it", async () => {
      const { id: tenantId } = await w.tenant();
      await source(tenantId, { status: "pending" });
      await lateSpam(tenantId, async () =>
        decide(tenantId, (await review(tenantId)).id, { action: "publish" }),
      );

      expect(await review(tenantId)).toMatchObject({ state: "published", live: LEAKS });
    });

    it("is not held back by a record the old app has since corrected", async () => {
      const { id: tenantId } = await w.tenant();
      const spam = record({ status: "spam" });
      await source(tenantId, { status: "pending" });
      await send(tenantId, [spam]);

      expect(await review(tenantId)).toMatchObject({ waiting: [{ heldBackAs: null }] });
    });
  });
});
