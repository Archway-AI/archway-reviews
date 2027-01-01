import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { decodePathSegment } from "../../src/api/admin-moderation.ts";
import { createPublicReadHandler } from "../../src/api/public-read.ts";
import { parseAuthorDisplayName, parseReviewContent } from "../../src/domain/content.ts";
import { csvRecords, type NormalizedImportRow } from "../../src/domain/import-key.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { runScreening } from "../../src/domain/screening.ts";
import { createImportService } from "../../src/service/importers.ts";
import { createProductGroupService } from "../../src/service/product-groups.ts";
import { createReviewsWorkerRunner } from "../../src/service/worker-runner.ts";
import { insertScreening } from "../../src/store/reviews.ts";
import { createWorld, reviewInput, type World } from "../support/world.ts";

const on = { profanity: true, personal_info: true, spam_links: true, duplicate: true };
const noDup = { duplicate: false };

describe("authorDisplayName and NUL validation", () => {
  it("trims, nulls blank, caps at 100 and rejects control characters", () => {
    expect(parseAuthorDisplayName("  Sam  ")).toEqual({ ok: true, value: "Sam" });
    expect(parseAuthorDisplayName("   ")).toEqual({ ok: true, value: null });
    expect(parseAuthorDisplayName(undefined)).toEqual({ ok: true, value: null });
    expect(parseAuthorDisplayName("a".repeat(100)).ok).toBe(true);
    expect(parseAuthorDisplayName("a".repeat(101))).toMatchObject({ ok: false });
    for (const bad of ["Sa\0m", "Sa\nm", "Sa\u0007m", "Sa m"]) {
      expect(parseAuthorDisplayName(bad)).toEqual({ ok: false, error: "invalid_characters" });
    }
  });

  it("rejects NUL in title and body and in decoded path segments", () => {
    expect(parseReviewContent({ title: "a\0b", body: "fine", rating: 4 })).toMatchObject({
      ok: false,
      error: "invalid_characters",
    });
    expect(parseReviewContent({ body: "bo\0dy", rating: 4 })).toMatchObject({ ok: false });
    expect(decodePathSegment("pk_a%00b")).toBeNull();
    expect(decodePathSegment("pk_ab")).toBe("pk_ab");
  });
});

describe("runScreening", () => {
  const base = { title: "Nice", body: "Works well for my tea.", authorName: "Sam" };

  it("screens the author name", () => {
    const flags = runScreening(
      { ...base, authorName: "Buy now www.spam.example or jo@example.com" },
      on,
      noDup,
    );
    expect(flags.map((f) => f.check).toSorted()).toEqual(["personal_info", "spam_links"]);
  });

  it("caps distinct spans per check, total findings and span length", () => {
    const links = Array.from({ length: 30 }, (_, i) => `https://spam.example/${i}`).join(" ");
    const flags = runScreening({ ...base, body: `${links} ${links}` }, on, noDup);
    expect(flags.filter((f) => f.check === "spam_links")).toHaveLength(5);

    const everything = [
      ...Array.from({ length: 10 }, (_, i) => `a${i}@example.com`),
      ...Array.from({ length: 10 }, (_, i) => `https://x.example/${i}`),
      ...Array.from({ length: 10 }, (_, i) => `fuck${"k".repeat(i)}`),
    ].join(" ");
    const many = runScreening({ ...base, body: everything }, on, { duplicate: true });
    expect(many.length).toBeLessThanOrEqual(20);
    for (const check of ["personal_info", "spam_links", "profanity"] as const) {
      expect(many.filter((f) => f.check === check).length).toBeLessThanOrEqual(5);
    }

    const long = runScreening(
      { ...base, body: `https://x.example/${"a".repeat(5000)}` },
      on,
      noDup,
    );
    expect(long[0]?.span).toHaveLength(200);
  });
});

describe("PR42 package 2 service behaviour", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  const flagCount = async (reviewId: string): Promise<number> =>
    (
      await w.pool.query<{ n: number }>(
        "select count(*)::int as n from screening_flag where review_id = $1",
        [reviewId],
      )
    ).rows[0]!.n;

  it("stores a trimmed author name, nulls a blank one and refuses bad ones as invalid_content", async () => {
    const { id } = await w.tenant();
    const submit = (displayName: string, body = "Keeps my tea warm for an hour.", title = "T") =>
      w.core.submitReview(
        id,
        reviewInput({
          content: { title, body, rating: 4 },
          author: { customerId: "c", displayName },
        }),
      );
    const stored = async (reviewId: string) =>
      (
        await w.pool.query<{ n: string | null }>(
          "select author_display_name as n from review where id = $1",
          [reviewId],
        )
      ).rows[0]!.n;
    expect(await stored((await submit("  Sam  ")).reviewId)).toBe("Sam");
    expect(await stored((await submit("   ")).reviewId)).toBeNull();
    for (const attempt of [
      submit("a".repeat(101)),
      submit("Sa\0m"),
      submit("Sam", "body\0x"),
      submit("Sam", "body", "ti\0tle"),
    ]) {
      await expect(attempt).rejects.toMatchObject({ code: "invalid_content" });
    }
  });

  it("flags spam in the author name and writes flags in one batch statement", async () => {
    const { id } = await w.tenant();
    const { reviewId } = await w.core.submitReview(
      id,
      reviewInput({
        content: { title: "T", body: "Perfectly fine body text here.", rating: 4 },
        author: { customerId: "c", displayName: "Visit https://spam.example now" },
      }),
    );
    expect(await flagCount(reviewId)).toBe(1);

    const query = vi.fn(() => Promise.resolve({ rows: [], rowCount: 0 }));
    const findings = Array.from({ length: 7 }, (_, i) => ({
      check: "spam_links" as const,
      span: `s${i}`,
    }));
    await insertScreening({ query } as never, {
      tenantId: id,
      reviewId,
      n: 9,
      state: "flagged",
      findings,
      now: w.clock.now(),
    });
    expect(query).toHaveBeenCalledTimes(2);
  });

  it("answers 404 for a NUL in the public key or path ids", async () => {
    const { publicKey } = await w.tenant();
    const handle = createPublicReadHandler({ pool: w.pool });
    for (const path of [
      "/v1/pk%00x/reviews/00000000-0000-4000-8000-000000000000",
      `/v1/${publicKey}/reviews/%00`,
      `/v1/${publicKey}/media/%00`,
      `/v1/${publicKey}/products/a%00b/reviews`,
    ]) {
      const res = await handle(new Request(`https://reviews.example${path}`));
      expect(res.status).toBe(404);
    }
  });

  it("refuses every product-group write on an uninstalled tenant and caps incoming shares", async () => {
    const groups = createProductGroupService({ pool: w.pool, clock: w.clock });
    const { id: owner } = await w.tenant();
    const { id: target } = await w.tenant();
    await groups.upsertGroup(owner, { groupKey: "g", scope: "bundle", title: "G" });
    await w.pool.query(
      `insert into product_review_group_share
         (owner_tenant_id, group_id, target_tenant_id, target_product_id, status, created_at)
       select g.tenant_id, g.id, $2, 'p' || n, 'pending', now()
       from product_review_group g, generate_series(1, 205) n where g.tenant_id = $1`,
      [owner, target],
    );
    expect(await groups.listIncomingShares(target)).toHaveLength(200);

    await w.pool.query("update tenant set uninstalled_at = now() where id = any($1)", [
      [owner, target],
    ]);
    const refused = { code: "illegal_transition" };
    const share = { groupKey: "g", targetTenantId: target, targetProductId: "p1" };
    await expect(
      groups.upsertGroup(owner, { groupKey: "h", scope: "bundle", title: "H" }),
    ).rejects.toMatchObject(refused);
    await expect(groups.addMembers(owner, "g", [{ productId: "a" }])).rejects.toMatchObject(
      refused,
    );
    await expect(groups.removeMember(owner, "g", "a")).rejects.toMatchObject(refused);
    await expect(groups.grantShare(owner, share)).rejects.toMatchObject(refused);
    await expect(groups.revokeShare(owner, share)).rejects.toMatchObject(refused);
    const shareId = "00000000-0000-4000-8000-000000000001";
    await expect(groups.acceptShare(target, shareId)).rejects.toMatchObject(refused);
    await expect(groups.revokeIncomingShare(target, shareId)).rejects.toMatchObject(refused);
  });

  it("does not publish an overdue review for a tenant that went inactive before the sweep", async () => {
    const { id } = await w.tenant();
    await w.core.submitReview(id, reviewInput());
    w.clock.advance(40 * 24 * 60 * 60 * 1000);
    await w.pool.query("update tenant set uninstalled_at = now() where id = $1", [id]);
    expect(await w.core.sweepDeadlines(id)).toEqual([]);
  });

  it("skips a fully redacted tenant with no pending cleanup, and still cleans one with leftovers", async () => {
    const { id: clean } = await w.tenant();
    const { id: dirty } = await w.tenant();
    await w.core.submitReview(dirty, reviewInput());
    await w.pool.query(
      "update tenant set redact_requested_at = now(), redacted_at = now() where id = any($1)",
      [[clean, dirty]],
    );
    const seen: string[] = [];
    const runner = createReviewsWorkerRunner({
      pool: w.pool,
      clock: w.clock,
      core: {
        sweepDeadlines: async () => [],
        finalizePendingErasures: async (tenantId) => {
          seen.push(tenantId);
          return [];
        },
      },
      cro: { refreshDailyRollups: async () => ({ upsertedRows: 0 }) as never },
      requests: null,
    });
    await runner.runTick();
    expect(seen).toContain(dirty);
    expect(seen).not.toContain(clean);
  });

  it.each([false, true])(
    "retries a pending incentive revocation for a fully redacted tenant and skips one with no work (additional receipt=%s)",
    async (additional) => {
      const { id: idle } = await w.tenant();
      const { id: pending } = await w.tenant();
      await w.core.submitReview(pending, reviewInput());
      await w.pool.query(
        `insert into incentive_issuance
         (tenant_id, review_id, reward_type, reward_value, provider, state, issued_at,
          expires_at, revocation_pending)
       select tenant_id, id, 'free_shipping', 0, 'test', 'erased', now(),
              now() + interval '1 day', $2
       from review where tenant_id = $1`,
        [pending, !additional],
      );
      if (additional)
        await w.pool.query(
          `insert into incentive_additional_receipt (tenant_id, review_id, external_discount_id)
       select tenant_id, review_id, 'extra' from incentive_issuance where tenant_id=$1`,
          [pending],
        );
      await w.pool.query(
        `update review set state = 'erased', erased_at = now(), scrubbed_at = now(),
         author_customer_id = null, author_display_name = null, author_email_hmac = null,
         author_email_key_id = null, order_id = null, line_item_id = null, variant_id = null
       where tenant_id = $1`,
        [pending],
      );
      await w.pool.query(
        "update tenant set redact_requested_at = now(), redacted_at = now() where id = any($1)",
        [[idle, pending]],
      );
      const retried: string[] = [];
      const runner = createReviewsWorkerRunner({
        pool: w.pool,
        clock: w.clock,
        core: { sweepDeadlines: async () => [], finalizePendingErasures: async () => [] },
        cro: { refreshDailyRollups: async () => ({ upsertedRows: 0 }) as never },
        requests: null,
        incentives: {
          retryPendingRevocations: async (tenantId: string) => {
            retried.push(tenantId);
            await w.pool.query(
              additional
                ? "update incentive_additional_receipt set revocation_pending = false where tenant_id = $1"
                : "update incentive_issuance set revocation_pending = false where tenant_id = $1",
              [tenantId],
            );
            return 1;
          },
        } as never,
      });
      await runner.runTick();
      expect(retried).toContain(pending);
      expect(retried).not.toContain(idle);
      const { rows } = await w.pool.query(
        `select 1 from incentive_issuance where tenant_id = $1 and revocation_pending
       union all select 1 from incentive_additional_receipt where tenant_id=$1 and revocation_pending`,
        [pending],
      );
      expect(rows).toHaveLength(0);
    },
  );
});

const importRow = (extra: Partial<NormalizedImportRow>): NormalizedImportRow => ({
  source: "import_okendo",
  sourceId: null,
  subjectKind: "product",
  productId: "p",
  productHandle: null,
  sku: null,
  title: "T",
  body: "Imported body text",
  rating: 4,
  submittedAt: new Date("2026-12-01T10:00:00.000Z"),
  authorName: "Rae",
  authorEmail: null,
  sourceStatus: "published",
  replyBody: null,
  replyDate: null,
  replyIsPublic: true,
  imageUrls: [],
  vendorVerifiedClaim: false,
  ...extra,
});

describe("importer hardening", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  it("rejects over-long or control-char names, drops bad replies but keeps their reviews, and trims names", async () => {
    const { id } = await w.tenant();
    const importer = createImportService({
      pool: w.pool,
      clock: w.clock,
      keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
      core: w.core,
      resolveProductId: () => "prod",
    });
    const rows = [
      importRow({ body: "ok one", authorName: "  Rae  ", replyBody: "Thanks for the feedback!" }),
      importRow({ body: "long name", authorName: "n".repeat(101) }),
      importRow({ body: "nul name", authorName: "Ra\0e" }),
      importRow({ body: "long reply", replyBody: "r".repeat(5001) }),
      importRow({ body: "nul reply", replyBody: "hi\0there" }),
      importRow({
        body: "lint reply",
        replyBody: "Please change your review and we will send a refund.",
      }),
    ];
    const report = await importer.importNormalizedRows(id, {
      source: "import_okendo",
      fileHash: "pr42-hash",
      rows,
    });
    expect(report.counts).toMatchObject({ created: 4, repliesDropped: 3 });
    expect(report.unmapped.map((u) => u.rowIndex)).toEqual([1, 2]);
    const { rows: stored } = await w.pool.query<{ n: string }>(
      "select author_display_name as n from review where tenant_id = $1",
      [id],
    );
    expect(stored).toEqual(Array.from({ length: 4 }, () => ({ n: "Rae" })));
    const { rows: replies } = await w.pool.query<{ body: string }>(
      "select body from reply where tenant_id = $1",
      [id],
    );
    expect(replies).toEqual([{ body: "Thanks for the feedback!" }]);
  });

  it("enforces maxTotalBytes in csvRecords", () => {
    const csv = `a,b\n${"x,y\n".repeat(100)}`;
    expect([...csvRecords(csv)]).toHaveLength(100);
    expect(() => [...csvRecords(csv, { maxTotalBytes: 50 })]).toThrow(
      expect.objectContaining({ code: "invalid_content" }),
    );
  });
});
