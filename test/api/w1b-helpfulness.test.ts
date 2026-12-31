// W1-B: shopper helpfulness votes and abuse reports. A vote or report names the shopper only by a
// tenant-keyed HMAC. A report never unpublishes a review (FTC 16 CFR 465.7): reaching the
// threshold raises one rating-blind moderation alert and nothing else.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import type { Actor } from "../../src/domain/actor.ts";
import type { AbuseAlertRecord } from "../../src/domain/helpfulness.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import {
  createAdminHelpfulnessHandler,
  createHelpfulnessHandler,
} from "../../src/api/helpfulness.ts";
import { createPublicReadHandler } from "../../src/api/public-read.ts";
import { createHelpfulness, type HelpfulnessService } from "../../src/service/helpfulness.ts";
import { createPublicReads } from "../../src/service/public-reads.ts";
import { reviewsAppPool } from "../support/db.ts";
import { agent, createWorld, lead, MINUTE, reviewInput, type World } from "../support/world.ts";

const APP = "https://reviews.example";
const SIGNAL_TABLES = [
  "review_helpfulness_vote",
  "review_helpfulness_summary",
  "review_abuse_report",
  "review_abuse_alert",
];

describe("W1-B helpfulness votes and abuse reports", () => {
  let w: World;
  let a: { id: string; publicKey: string };
  let b: { id: string; publicKey: string };
  let helpfulness: HelpfulnessService;
  let handle: (request: Request) => Promise<Response>;
  const alerts: { tenantId: string; alert: AbuseAlertRecord }[] = [];
  let n = 0;

  async function published(tenantId: string, publish = true): Promise<string> {
    n += 1;
    w.clock.advance(MINUTE);
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({
        subject: { kind: "product", productId: "mug" },
        order: { orderId: `order-${n}`, lineItemId: `li-${n}` },
        author: { customerId: `c-${n}`, displayName: "Sam", email: `s${n}@example.com` },
      }),
    );
    if (publish) await w.decide(tenantId, reviewId, { action: "publish" }, lead, `pub-${n}`);
    return reviewId;
  }

  const post = (
    tenant: { publicKey: string },
    reviewId: string,
    action: "vote" | "report",
    body: unknown,
    shopper: { ip?: string; ua?: string } = {},
  ) =>
    handle(
      new Request(`${APP}/v1/${tenant.publicKey}/reviews/${reviewId}/${action}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": shopper.ip ?? "203.0.113.7",
          "user-agent": shopper.ua ?? "Shopper Browser/1.0",
        },
        body: JSON.stringify(body),
      }),
    );

  async function rows(table: string, tenantId: string): Promise<Record<string, unknown>[]> {
    return (await w.pool.query(`select * from ${table} where tenant_id = $1`, [tenantId])).rows;
  }

  beforeAll(async () => {
    w = await createWorld();
    a = await w.tenant();
    b = await w.tenant();
    helpfulness = createHelpfulness({
      pool: w.pool,
      clock: w.clock,
      keyring: derivedKeyring({ k1: new Uint8Array(32).fill(9) }, "k1"),
      onAbuseAlertInTx: async (_db, tenantId, alert) => {
        alerts.push({ tenantId, alert });
      },
    });
    handle = createHelpfulnessHandler({
      reads: createPublicReads(w.pool),
      helpfulness,
      voteRateLimitPerMinute: 0,
      reportRateLimitPerMinute: 0,
    });
  });
  afterAll(() => w.close());

  it("counts one vote per shopper, changes it in place, and shows the counts on the product page", async () => {
    const reviewId = await published(a.id);
    const vote = async (value: string, shopper = {}) =>
      (await post(a, reviewId, "vote", { vote: value }, shopper)).json();
    expect(await vote("yes")).toEqual({
      reviewId,
      helpfulYesCount: 1,
      helpfulNoCount: 0,
      yourVote: "yes",
    });
    expect(await vote("yes")).toMatchObject({ helpfulYesCount: 1, helpfulNoCount: 0 });
    expect(await vote("no")).toMatchObject({
      helpfulYesCount: 0,
      helpfulNoCount: 1,
      yourVote: "no",
    });
    expect(await vote("yes", { ua: "Other Browser/2.0" })).toMatchObject({
      helpfulYesCount: 1,
      helpfulNoCount: 1,
    });
    expect(await vote("yes", { ip: "198.51.100.4" })).toMatchObject({
      helpfulYesCount: 2,
      helpfulNoCount: 1,
    });

    const page = (await (
      await createPublicReadHandler({ pool: w.pool })(
        new Request(`${APP}/v1/${a.publicKey}/products/mug/reviews`),
      )
    ).json()) as { reviews: { id: string; helpfulYesCount: number; helpfulNoCount: number }[] };
    expect(page.reviews.find((r) => r.id === reviewId)).toMatchObject({
      helpfulYesCount: 2,
      helpfulNoCount: 1,
    });
  });

  it("keeps the counts exact under concurrent votes", async () => {
    const reviewId = await published(a.id);
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        post(a, reviewId, "vote", { vote: i % 3 === 0 ? "no" : "yes" }, { ip: `10.9.0.${i}` }),
      ),
    );
    expect(results.map((r) => r.status)).toEqual(Array(12).fill(200));
    const [summary] = await rows("review_helpfulness_summary", a.id).then((all) =>
      all.filter((row) => row.review_id === reviewId),
    );
    expect(summary).toMatchObject({ yes_count: 8, no_count: 4 });
  });

  it("stores no address or user agent, only a 64-hex HMAC that differs per shop", async () => {
    const inA = await published(a.id);
    const inB = await published(b.id);
    const shopper = { ip: "192.0.2.55", ua: "Distinct Agent/9.9" };
    await post(a, inA, "vote", { vote: "yes" }, shopper);
    await post(b, inB, "vote", { vote: "yes" }, shopper);
    await post(a, inA, "report", { reason: "spam" }, shopper);
    const stored = JSON.stringify([
      ...(await rows("review_helpfulness_vote", a.id)),
      ...(await rows("review_helpfulness_vote", b.id)),
      ...(await rows("review_abuse_report", a.id)),
    ]);
    for (const secret of ["192.0.2.55", "Distinct Agent", "203.0.113.7", "Shopper Browser"]) {
      expect(stored).not.toContain(secret);
    }
    const hmacOf = async (tenantId: string, reviewId: string) =>
      (await rows("review_helpfulness_vote", tenantId)).filter((r) => r.review_id === reviewId);
    const [voteA] = await hmacOf(a.id, inA);
    const [voteB] = await hmacOf(b.id, inB);
    expect(voteA?.voter_hmac).toMatch(/^[0-9a-f]{64}$/);
    expect(voteA?.voter_hmac).not.toBe(voteB?.voter_hmac);
  });

  it("answers 404 for a review that is pending, unpublished, erased, missing or another shop's", async () => {
    const pending = await published(a.id, false);
    const unpublished = await published(a.id);
    await w.decide(
      a.id,
      unpublished,
      { action: "unpublish", reason: "unrelated", evidence: { kind: "span", quote: "tea" } },
      lead,
      `unpub-${unpublished}`,
    );
    const erased = await published(a.id);
    await w.core.eraseReview(a.id, erased);
    const others = await published(b.id);
    for (const reviewId of [
      pending,
      unpublished,
      erased,
      others,
      "5b0f6a2e-0d7e-4f0e-9a43-3a1d6b1f5c11",
      "nope",
    ]) {
      for (const [action, body] of [
        ["vote", { vote: "yes" }],
        ["report", { reason: "spam" }],
      ] as const) {
        const res = await post(a, reviewId, action, body);
        expect(res.status, `${action} ${reviewId}`).toBe(404);
        expect(await res.json()).toEqual({ error: "not_found" });
      }
    }
    expect(
      (await post({ publicKey: "pk_unknown_key" }, others, "vote", { vote: "yes" })).status,
    ).toBe(404);
  });

  it("answers 404 and writes nothing once the shop is uninstalled or asked to redact, even with its key still cached", async () => {
    for (const lifecycle of ["uninstalled", "redaction_requested"] as const) {
      const shop = await w.tenant();
      const reviewId = await published(shop.id);
      // The key resolved before the lifecycle changed, as a warm key cache would serve it.
      const cached = createHelpfulnessHandler({
        reads: { tenantForKey: async () => shop.id },
        helpfulness,
        voteRateLimitPerMinute: 0,
        reportRateLimitPerMinute: 0,
      });
      const send = (action: "vote" | "report", body: unknown, ip: string) =>
        cached(
          new Request(`${APP}/v1/${shop.publicKey}/reviews/${reviewId}/${action}`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-forwarded-for": ip },
            body: JSON.stringify(body),
          }),
        );
      // Two reporters now, so the next one would cross the threshold of 3.
      for (const ip of ["10.8.0.1", "10.8.0.2"]) {
        expect((await send("report", { reason: "spam" }, ip)).status).toBe(202);
      }
      await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [
        shop.id,
        w.clock.now(),
      ]);
      if (lifecycle === "redaction_requested") {
        expect(await w.core.requestTenantRedaction(shop.id)).toBe(true);
      }
      const alertsBefore = alerts.length;
      const vote = await send("vote", { vote: "yes" }, "10.8.0.3");
      expect(vote.status, `${lifecycle} vote`).toBe(404);
      expect(await vote.json()).toEqual({ error: "not_found" });
      const report = await send("report", { reason: "spam" }, "10.8.0.3");
      expect(report.status, `${lifecycle} report`).toBe(404);
      expect(await report.json()).toEqual({ error: "not_found" });
      expect(alerts.length).toBe(alertsBefore);
      expect((await rows("review_helpfulness_vote", shop.id)).length, lifecycle).toBe(0);
      expect((await rows("review_helpfulness_summary", shop.id)).length, lifecycle).toBe(0);
      expect((await rows("review_abuse_report", shop.id)).length, lifecycle).toBe(2);
      expect((await rows("review_abuse_alert", shop.id)).length, lifecycle).toBe(0);
    }
  });

  it("answers 400 for a bad vote or report body", async () => {
    const reviewId = await published(a.id);
    for (const body of [{}, { vote: "maybe" }, { vote: 1 }, "yes", null]) {
      expect((await post(a, reviewId, "vote", body)).status, JSON.stringify(body)).toBe(400);
    }
    for (const body of [
      {},
      { reason: "boring" },
      { reason: "spam", note: 5 },
      { reason: "spam", note: "x".repeat(501) },
      { reason: "spam", note: "a\u0000b" },
    ]) {
      expect((await post(a, reviewId, "report", body)).status, JSON.stringify(body)).toBe(400);
    }
  });

  it("records one report per shopper, raises one rating-blind alert at 3 distinct reporters, and keeps the review published", async () => {
    const reviewId = await published(a.id);
    const report = (ip: string, body: unknown = { reason: "spam" }) =>
      post(a, reviewId, "report", body, { ip });
    const before = alerts.length;
    expect((await report("10.2.0.1", { reason: "fake", note: "  Copied text  " })).status).toBe(
      202,
    );
    expect((await report("10.2.0.1", { reason: "abusive" })).status).toBe(202);
    expect((await report("10.2.0.2")).status).toBe(202);
    expect(alerts.length).toBe(before);
    expect(await (await report("10.2.0.3", { reason: "spam", note: "" })).json()).toEqual({
      reviewId,
      reported: true,
    });
    expect((await report("10.2.0.4")).status).toBe(202);
    expect((await report("10.2.0.5")).status).toBe(202);

    const raised = alerts.slice(before);
    expect(raised).toHaveLength(1);
    expect(raised[0]?.tenantId).toBe(a.id);
    expect(raised[0]?.alert).toMatchObject({
      reviewId,
      subjectKind: "product",
      productId: "mug",
      reportCount: 3,
      threshold: 3,
      reasons: { spam: 2, fake: 1, abusive: 0, personal_info: 0, unrelated: 0 },
    });
    expect(JSON.stringify(raised[0]?.alert)).not.toMatch(/rating|Copied/i);

    const { rows: state } = await w.pool.query<{ state: string }>(
      "select state from review where id = $1",
      [reviewId],
    );
    expect(state[0]?.state).toBe("published");
    const single = await createPublicReadHandler({ pool: w.pool })(
      new Request(`${APP}/v1/${a.publicKey}/reviews/${reviewId}`),
    );
    expect(single.status).toBe(200);

    const stored = (await rows("review_abuse_report", a.id)).filter(
      (r) => r.review_id === reviewId,
    );
    expect(stored).toHaveLength(5);
    expect(stored.find((r) => r.reason === "fake")?.note).toBe("Copied text");
    expect(stored.filter((r) => r.note === null)).toHaveLength(4);
  });

  it("raises exactly one alert when the threshold is crossed by concurrent reports", async () => {
    const reviewId = await published(a.id);
    const before = alerts.length;
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        post(a, reviewId, "report", { reason: "unrelated" }, { ip: `10.3.0.${i}` }),
      ),
    );
    expect(results.map((r) => r.status)).toEqual(Array(6).fill(202));
    expect(alerts.slice(before).filter((x) => x.alert.reviewId === reviewId)).toHaveLength(1);
    expect(
      (await rows("review_abuse_alert", a.id)).filter((r) => r.review_id === reviewId),
    ).toMatchObject([{ report_count: 3, threshold: 3 }]);
  });

  it("shows a person the reports on a review, newest first, and never the reporter's hash", async () => {
    const reviewId = await published(a.id);
    await post(
      a,
      reviewId,
      "report",
      { reason: "personal_info", note: "Has a phone number" },
      { ip: "10.4.0.1" },
    );
    w.clock.advance(MINUTE);
    await post(a, reviewId, "report", { reason: "spam" }, { ip: "10.4.0.2" });
    const as = (actor: Actor, tenantId = a.id) =>
      createAdminHelpfulnessHandler({
        helpfulness,
        authenticate: async () => ({ tenantId, actor }),
      });
    const url = `${APP}/v1/admin/reviews/${reviewId}/reports`;
    const res = await as(lead)(new Request(url));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown> & {
      reports: Record<string, unknown>[];
    };
    expect(body).toMatchObject({
      reviewId,
      threshold: 3,
      reportCount: 2,
      alertedAt: null,
      reasons: { personal_info: 1, spam: 1, abusive: 0, fake: 0, unrelated: 0 },
    });
    expect(body.reports.map((r) => [r.reason, r.note])).toEqual([
      ["spam", null],
      ["personal_info", "Has a phone number"],
    ]);
    expect(Object.keys(body.reports[0] ?? {}).toSorted()).toEqual([
      "createdAt",
      "id",
      "note",
      "reason",
    ]);
    expect(JSON.stringify(body)).not.toMatch(/hmac/i);

    expect((await as(agent)(new Request(url))).status).toBe(403);
    expect((await as(lead, b.id)(new Request(url))).status).toBe(404);
    expect((await as(lead)(new Request(`${APP}/v1/admin/reviews/not-a-uuid/reports`))).status).toBe(
      404,
    );
    const anonymous = createAdminHelpfulnessHandler({
      helpfulness,
      authenticate: async () => null,
    });
    expect((await anonymous(new Request(url))).status).toBe(401);
  });

  it("limits votes and reports per client address before reading the key", async () => {
    let lookups = 0;
    const limited = createHelpfulnessHandler({
      reads: {
        tenantForKey: async () => {
          lookups += 1;
          return null;
        },
      },
      helpfulness,
      voteRateLimitPerMinute: 2,
      reportRateLimitPerMinute: 1,
    });
    const send = (action: "vote" | "report", ip: string) =>
      limited(
        new Request(
          `${APP}/v1/${a.publicKey}/reviews/5b0f6a2e-0d7e-4f0e-9a43-3a1d6b1f5c11/${action}`,
          {
            method: "POST",
            headers: { "x-forwarded-for": ip },
            body: "{}",
          },
        ),
      );
    expect((await send("vote", "10.5.0.1")).status).toBe(404);
    expect((await send("vote", "10.5.0.1")).status).toBe(404);
    expect((await send("vote", "10.5.0.1")).status).toBe(429);
    expect((await send("report", "10.5.0.1")).status).toBe(404);
    expect((await send("report", "10.5.0.1")).status).toBe(429);
    expect((await send("vote", "10.5.0.2")).status).toBe(404);
    expect(lookups).toBe(4);
  });

  it("keeps every signal table under FORCE row level security for the app role", async () => {
    const reviewId = await published(a.id);
    await post(a, reviewId, "vote", { vote: "yes" });
    await post(a, reviewId, "report", { reason: "spam" });
    const app: pg.Pool = await reviewsAppPool(w.pool);
    try {
      for (const table of SIGNAL_TABLES) {
        const { rows: flags } = await w.pool.query<{ rls: boolean; forced: boolean }>(
          "select relrowsecurity as rls, relforcerowsecurity as forced from pg_class where relname = $1",
          [table],
        );
        expect(flags[0], table).toEqual({ rls: true, forced: true });
        const unscoped = await app.query(`select count(*)::int as n from ${table}`);
        expect(unscoped.rows[0]?.n, table).toBe(0);
      }
      const client = await app.connect();
      try {
        await client.query("begin");
        await client.query("select set_config('app.workspace_id', $1, true)", [b.id]);
        const { rows: seen } = await client.query(
          "select count(*)::int as n from review_helpfulness_vote where review_id = $1",
          [reviewId],
        );
        expect(seen[0]?.n).toBe(0);
        await expect(
          client.query(
            `insert into review_helpfulness_vote (tenant_id, review_id, voter_hmac, vote, created_at, updated_at)
             values ($1, $2, repeat('a', 64), 'yes', now(), now())`,
            [a.id, reviewId],
          ),
        ).rejects.toThrow(/row-level security/);
        await client.query("rollback");
        await client.query("begin");
        await client.query("select set_config('app.workspace_id', $1, true)", [a.id]);
        await expect(
          client.query("update review_abuse_report set reason = 'fake' where review_id = $1", [
            reviewId,
          ]),
        ).rejects.toThrow(/permission denied/);
      } finally {
        await client.query("rollback");
        client.release();
      }
    } finally {
      await app.end();
    }
  });

  it("deletes a review's votes, reports and alert when the review is erased", async () => {
    const reviewId = await published(a.id);
    const kept = await published(a.id);
    for (const id of [reviewId, kept]) {
      for (const ip of ["10.6.0.1", "10.6.0.2", "10.6.0.3"]) {
        await post(a, id, "vote", { vote: "yes" }, { ip });
        await post(a, id, "report", { reason: "spam" }, { ip });
      }
    }
    const of = async (table: string, id: string) =>
      (await rows(table, a.id)).filter((r) => r.review_id === id).length;
    for (const table of SIGNAL_TABLES) expect(await of(table, reviewId), table).toBeGreaterThan(0);
    await w.core.eraseReview(a.id, reviewId);
    for (const table of SIGNAL_TABLES) {
      expect(await of(table, reviewId), table).toBe(0);
      expect(await of(table, kept), table).toBeGreaterThan(0);
    }
  });

  it("deletes every vote, report and alert of a shop on shop/redact", async () => {
    const shop = await w.tenant();
    const reviewId = await published(shop.id);
    for (const ip of ["10.7.0.1", "10.7.0.2", "10.7.0.3"]) {
      await post(shop, reviewId, "vote", { vote: "no" }, { ip });
      await post(shop, reviewId, "report", { reason: "abusive" }, { ip });
    }
    const before = Object.fromEntries(
      await Promise.all(SIGNAL_TABLES.map(async (t) => [t, (await rows(t, shop.id)).length])),
    );
    expect(before).toEqual({
      review_helpfulness_vote: 3,
      review_helpfulness_summary: 1,
      review_abuse_report: 3,
      review_abuse_alert: 1,
    });
    await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [
      shop.id,
      w.clock.now(),
    ]);
    expect(await w.core.requestTenantRedaction(shop.id)).toBe(true);
    const settle = async () => {
      const open = await w.core.outbox(shop.id, { open: true });
      await w.core.markOutboxDone(
        shop.id,
        open.map((job) => job.id),
      );
    };
    let completed = false;
    for (let pass = 0; pass < 5 && !completed; pass++) {
      completed = (
        await w.core.processTenantRedaction(shop.id, { drainCacheInvalidations: settle })
      ).completed;
    }
    expect(completed).toBe(true);
    for (const table of SIGNAL_TABLES) expect((await rows(table, shop.id)).length, table).toBe(0);
  });
});
