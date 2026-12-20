// Done-when: "the integrity check computes on fixtures" (§5.4). The arithmetic is checked on pure
// rows in test/domain/integrity.test.ts. This runs it over real decisions made through the core.
import { afterAll, assert, beforeAll, describe, expect, it } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createImportService } from "../../src/service/importers.ts";
import { createWorld, DAY, lead, reviewInput, type World } from "../support/world.ts";

const HOUR = 3_600_000;

describe("integrity check over stored decisions", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  it("compares 1 to 3 stars with 4 to 5 stars from the decision log", async () => {
    const t = (await w.tenant()).id;
    const submit = async (rating: number, body: string) =>
      (await w.core.submitReview(t, reviewInput({ content: { body, rating } }))).reviewId;
    const lowReject = await submit(1, "low reject");
    const lowPublish = await submit(2, "low publish");
    await submit(3, "low rule");
    const highA = await submit(5, "high a");
    const highB = await submit(4, "high b");
    const erased = await submit(1, "erased one");
    await w.core.eraseReview(t, erased);

    w.clock.advance(2 * HOUR);
    await w.decide(t, highA, { action: "publish" }, lead, "i-1");
    w.clock.advance(2 * HOUR);
    await w.decide(t, highB, { action: "publish" }, lead, "i-2");
    w.clock.advance(6 * HOUR); // 10 h after submission
    await w.decide(
      t,
      lowReject,
      { action: "reject", reason: "unrelated", evidence: { kind: "span", quote: "low reject" } },
      lead,
      "i-3",
    );
    w.clock.advance(10 * HOUR); // 20 h
    await w.decide(t, lowPublish, { action: "publish" }, lead, "i-4");
    w.clock.advance(14 * DAY - 20 * HOUR); // day 14
    expect(await w.core.sweepDeadlines(t)).toHaveLength(1);

    const report = await w.core.integrityReport(
      t,
      { from: new Date("2026-12-01T00:00:00Z"), to: new Date("2026-12-02T00:00:00Z") },
      { minSample: 2 },
    );
    // Low: 3 reviews decided; 2 published, 1 of them by the rule. Times 10 h, 20 h and 14 d.
    expect(report.low).toEqual({
      total: 3,
      decided: 3,
      publishedShare: 2 / 3,
      autoPublishShare: 1 / 2,
      medianDecisionMs: 20 * HOUR,
    });
    // High: 2 reviews, both published by a person, after 2 h and 4 h.
    expect(report.high).toEqual({
      total: 2,
      decided: 2,
      publishedShare: 1,
      autoPublishShare: 0,
      medianDecisionMs: 3 * HOUR,
    });
    expect(report.gaps.publishedShare).toBeCloseTo(1 / 3);
    expect(report.sampleRecommended).toBe(true);
  });

  it("reflects a one-star unpublish and its reversal without double-counting decisions", async () => {
    const { id } = await w.tenant();
    const from = w.clock.now();
    const low = await w.core.submitReview(
      id,
      reviewInput({ content: { rating: 1, body: "Poor finish" } }),
    );
    const high = await w.core.submitReview(
      id,
      reviewInput({ content: { rating: 5, body: "Lovely finish" } }),
    );
    w.clock.advance(HOUR);
    await w.decide(id, low.reviewId, { action: "publish" }, lead, "low");
    await w.decide(id, high.reviewId, { action: "publish" }, lead, "high");
    const report = () => w.core.integrityReport(id, { from, to: w.clock.now() }, { minSample: 1 });
    const before = await report();
    expect(before.gaps.publishedShare).toBe(0);
    w.clock.advance(HOUR);
    const removal = await w.decide(
      id,
      low.reviewId,
      {
        action: "unpublish",
        reason: "unrelated",
        evidence: { kind: "span", quote: "Poor finish" },
      },
      lead,
      "hide",
    );
    const after = await report();
    expect(after.low).toMatchObject({ decided: 1, publishedShare: 0, medianDecisionMs: HOUR });
    expect(after.gaps.publishedShare).toBe(1);
    expect(after.reasons).toEqual(["published_share_gap"]);
    await w.decide(id, low.reviewId, { action: "revert", decisionId: removal.id }, lead, "restore");
    expect(await report()).toEqual(before);
  });

  it("leaves another tenant's reviews and reviews outside the window out", async () => {
    const t = (await w.tenant()).id;
    const other = (await w.tenant()).id;
    const mine = await w.core.submitReview(t, reviewInput({ content: { body: "in", rating: 5 } }));
    const theirs = await w.core.submitReview(
      other,
      reviewInput({ content: { body: "other", rating: 5 } }),
    );
    await w.decide(t, mine.reviewId, { action: "publish" }, lead, "window-in");
    await w.decide(other, theirs.reviewId, { action: "publish" }, lead, "window-other");
    const report = await w.core.integrityReport(
      t,
      { from: new Date("2026-01-01T00:00:00Z"), to: new Date("2026-02-01T00:00:00Z") },
      { minSample: 0 },
    );
    expect(report.low.total + report.high.total).toBe(0);
    const now = await w.core.integrityReport(
      t,
      { from: new Date("2026-12-01T00:00:00Z"), to: new Date("2027-01-01T00:00:00Z") },
      { minSample: 0 },
    );
    expect(now.high.total).toBe(1);
  });

  // Review finding S3: decisions on edits count, grouped by the rating of the revision they
  // decided. Without this, rejecting every edit that lowers a rating never showed in the check.
  it("counts decisions on edits, by the rating of the edit", async () => {
    const t = (await w.tenant()).id;
    const submitPublished = async (body: string, rating: number) => {
      const id = (await w.core.submitReview(t, reviewInput({ content: { body, rating } })))
        .reviewId;
      await w.decide(t, id, { action: "publish" }, lead, `s3-pub-${body}`);
      return id;
    };
    const from = new Date("2026-12-01T00:00:00Z");
    const to = new Date("2027-12-01T00:00:00Z");

    const a = await submitPublished("first mug", 5);
    const b = await submitPublished("second mug", 5);
    // The two reviews started as 5 stars. Their edits lower the rating to 1 and 2.
    w.clock.advance(HOUR);
    await w.core.submitRevision(t, a, { body: "first mug, angrier", rating: 1 });
    await w.core.submitRevision(t, b, { body: "second mug, angry", rating: 2 });
    w.clock.advance(HOUR);
    await w.decide(
      t,
      a,
      { action: "reject", reason: "unrelated", evidence: { kind: "span", quote: "mug" } },
      lead,
      "s3-rej-a",
    );
    w.clock.advance(HOUR);
    await w.decide(t, b, { action: "publish" }, lead, "s3-pub-b2");

    const report = await w.core.integrityReport(t, { from, to }, { minSample: 1 });
    // High group: the two original publishes, both decided.
    expect(report.high).toMatchObject({ total: 2, decided: 2, publishedShare: 1 });
    // Low group: the two edits. One rejected after 1 h, one published after 2 h.
    expect(report.low).toMatchObject({ total: 2, decided: 2, publishedShare: 1 / 2 });
    expect(report.low.medianDecisionMs).toBe(1.5 * HOUR);
  });

  it("leaves revisions that nobody decided out of the counts", async () => {
    const t = (await w.tenant()).id;
    const id = (
      await w.core.submitReview(t, reviewInput({ content: { body: "v1 mug", rating: 5 } }))
    ).reviewId;
    await w.core.submitRevision(t, id, { body: "v2 mug", rating: 1 });
    await w.core.submitRevision(t, id, { body: "v3 mug", rating: 2 });
    const report = await w.core.integrityReport(
      t,
      { from: new Date("2026-12-01T00:00:00Z"), to: new Date("2027-12-01T00:00:00Z") },
      { minSample: 0 },
    );
    // Revision 1 and 2 were replaced before any decision, and revision 3 still waits for one.
    expect(report.high.total).toBe(0);
    expect(report.low).toMatchObject({ total: 0, decided: 0 });
  });

  it("counts a one-star import from its first human decision through restoration", async () => {
    const { id } = await w.tenant();
    const importer = createImportService({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
      resolveProductId: ({ productId }) => productId,
    });
    const from = new Date(w.clock.now().getTime() - HOUR);
    await importer.importJudgemeCsv(
      id,
      `body,rating,review_date,product_id,status\nCracked mug,1,${from.toISOString()},p1,published`,
    );
    const [publication] = await w.core.outbox(id);
    assert(publication);
    const { reviewId } = publication;
    const report = async () =>
      (await w.core.integrityReport(id, { from, to: w.clock.now() }, { minSample: 0 })).low;
    w.clock.advance(HOUR);
    expect((await report()).decided).toBe(0);
    const removal = await w.decide(
      id,
      reviewId,
      {
        action: "unpublish",
        reason: "unrelated",
        evidence: { kind: "span", quote: "Cracked mug" },
      },
      lead,
      "hide-import",
    );
    w.clock.advance(HOUR);
    const decided = { total: 1, decided: 1, medianDecisionMs: 2 * HOUR };
    expect(await report()).toMatchObject({ ...decided, publishedShare: 0 });
    await w.decide(
      id,
      reviewId,
      { action: "revert", decisionId: removal.id },
      lead,
      "restore-import",
    );
    w.clock.advance(1);
    expect(await report()).toMatchObject({ ...decided, publishedShare: 1, autoPublishShare: 0 });
  });

  it("includes older reviews when unpublished or restored in the half-open decision window", async () => {
    const { id } = await w.tenant();
    const { reviewId } = await w.core.submitReview(
      id,
      reviewInput({ content: { body: "Rough edges", rating: 1 } }),
    );
    w.clock.advance(14 * DAY);
    await w.core.sweepDeadlines(id);
    w.clock.advance(31 * DAY);
    const removal = await w.decide(
      id,
      reviewId,
      {
        action: "unpublish",
        reason: "unrelated",
        evidence: { kind: "span", quote: "Rough edges" },
      },
      lead,
      "hide-old",
    );
    const report = async () => {
      const to = w.clock.now();
      const from = new Date(to.getTime() - 30 * DAY);
      return (await w.core.integrityReport(id, { from, to }, { minSample: 0 })).low;
    };
    expect((await report()).total).toBe(0);
    w.clock.advance(1);
    const decided = { total: 1, decided: 1, medianDecisionMs: 14 * DAY };
    expect(await report()).toMatchObject({ ...decided, publishedShare: 0 });
    await w.decide(id, reviewId, { action: "revert", decisionId: removal.id }, lead, "restore-old");
    w.clock.advance(30 * DAY);
    expect(await report()).toMatchObject({ ...decided, publishedShare: 1, autoPublishShare: 1 });
    w.clock.advance(1);
    expect((await report()).total).toBe(0);
  });
});
