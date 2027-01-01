import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAdminModerationHandler } from "../../src/api/admin-moderation.ts";
import type { Actor } from "../../src/domain/actor.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { REVIEW_EXPORT_LIMIT } from "../../src/domain/review-export.ts";
import { createReviewCore, type ReviewCore } from "../../src/service/review-core.ts";
import { seedDecidedReviews, seedTable } from "../support/decided-reviews-fixture.ts";
import { reviewsAppPool } from "../support/db.ts";
import {
  DAY,
  agent,
  createWorld,
  lead,
  moderator,
  reviewInput,
  type World,
} from "../support/world.ts";

const COLUMNS = [
  "review_id",
  "product_id",
  "product_title",
  "state",
  "rating",
  "verified_buyer",
  "author_display_name",
  "title",
  "body",
  "submitted_at",
  "published_at",
  "reply_body",
  "reply_posted_at",
  "helpful_yes",
  "helpful_no",
  "media_urls",
];

/** A minimal RFC 4180 reader: records are CRLF-terminated, quoted fields may hold CR and LF. */
function parseCsv(csv: string): Record<string, string>[] {
  const records: string[][] = [];
  let record: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < csv.length; i++) {
    const c = csv[i]!;
    if (quoted && c === '"' && csv[i + 1] === '"') {
      field += '"';
      i++;
    } else if (quoted) {
      if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') {
      quoted = true;
    } else if (c === ",") {
      record.push(field);
      field = "";
    } else if (c === "\r" && csv[i + 1] === "\n") {
      record.push(field);
      records.push(record);
      record = [];
      field = "";
      i++;
    } else {
      field += c;
    }
  }
  expect(field).toBe("");
  expect(record).toEqual([]);
  const [header, ...rows] = records;
  expect(header).toEqual(COLUMNS);
  return rows.map((row) => Object.fromEntries(COLUMNS.map((name, i) => [name, row[i]!])));
}

describe("W2-A GET /v1/admin/reviews?export=csv over PostgreSQL", () => {
  let w: World;
  let appPool: pg.Pool;
  let core: ReviewCore;
  let tenant: { id: string; publicKey: string };
  let other: { id: string; publicKey: string };
  const ids = { tricky: "", rejected: "", cup: "", pending: "", foreign: "", photo: "" };

  const handler = (tenantId: string, actor: Actor, coreOverride?: Partial<ReviewCore>) =>
    createAdminModerationHandler({
      pool: appPool,
      core: { ...core, ...coreOverride },
      requests: {
        healthCard: async () => {
          throw new Error("Unexpected request health read");
        },
      },
      publicBaseUrl: "https://reviews.example.org/",
      authenticate: async () => ({ tenantId, actor }),
    });

  const get = (query: string, actor: Actor = lead, tenantId = tenant.id) =>
    handler(tenantId, actor)(new Request(`https://api.internal/v1/admin/reviews${query}`));

  async function submit(
    tenantId: string,
    productId: string,
    content: { title: string | null; body: string; rating: number },
    displayName = "Sam",
  ): Promise<string> {
    w.clock.advance(60_000);
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({
        subject: { kind: "product", productId },
        content,
        author: { customerId: `c-${randomUUID()}`, displayName, email: "buyer@example.com" },
        order: { orderId: `o-${randomUUID()}`, lineItemId: "li-1" },
      }),
    );
    return reviewId;
  }

  beforeAll(async () => {
    w = await createWorld();
    appPool = await reviewsAppPool(w.pool);
    core = createReviewCore({
      pool: appPool,
      clock: w.clock,
      keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
    });
    tenant = await w.tenant();
    other = await w.tenant();
    const publish = (tenantId: string, reviewId: string) =>
      w.decide(tenantId, reviewId, { action: "publish" }, lead, randomUUID());

    ids.tricky = await submit(
      tenant.id,
      "mug",
      { title: 'Big, "sturdy" mug', body: "First line.\nSecond line, with a comma.", rating: 5 },
      "=HYPERLINK(1)",
    );
    await publish(tenant.id, ids.tricky);
    ids.rejected = await submit(tenant.id, "mug", {
      title: null,
      body: "Rejected text.",
      rating: 2,
    });
    await w.decide(
      tenant.id,
      ids.rejected,
      {
        action: "reject",
        reason: "fake",
        evidence: { kind: "note", text: "Near-identical text to other submissions." },
      },
      lead,
      randomUUID(),
    );
    ids.cup = await submit(tenant.id, "cup", { title: "Cup", body: "Fine cup.", rating: 3 });
    await publish(tenant.id, ids.cup);
    ids.pending = await submit(tenant.id, "mug", {
      title: null,
      body: "Still pending.",
      rating: 4,
    });
    ids.foreign = await submit(other.id, "mug", { title: null, body: "Other store.", rating: 1 });
    await publish(other.id, ids.foreign);

    const at = (days: number) => new Date(w.clock.now().getTime() + days * DAY);
    await w.pool.query(
      `insert into reply (tenant_id, review_id, shown_on_site, emailed, body, author_id, posted_at)
       values ($1, $2, false, false, 'Older private note', 'lead-1', $3),
              ($1, $2, true, false, 'Public thanks, friend', 'lead-1', $4),
              ($1, $2, false, false, 'Newest private note', 'lead-1', $5)`,
      [tenant.id, ids.tricky, at(1), at(2), at(3)],
    );
    ids.photo = (
      await w.pool.query<{ id: string }>(
        `insert into review_media (tenant_id, review_id, kind, storage_key, status)
         values ($1, $2, 'image', 'k/published.jpg', 'published'),
                ($1, $2, 'image', 'k/rejected.jpg', 'rejected')
         returning id, status`,
        [tenant.id, ids.tricky],
      )
    ).rows[0]!.id;
    await w.pool.query(
      `insert into review_media (tenant_id, review_id, kind, storage_key, status)
       values ($1, $2, 'image', 'k/on-rejected-review.jpg', 'published')`,
      [tenant.id, ids.rejected],
    );
    await w.pool.query(
      `insert into review_helpfulness_summary (tenant_id, review_id, yes_count, no_count)
       values ($1, $2, 7, 2)`,
      [tenant.id, ids.tricky],
    );
    await w.pool.query(
      `insert into product_name (tenant_id, product_id, name, named_at) values ($1, 'mug', '-Blue, mug', $2)`,
      [tenant.id, w.clock.now()],
    );
  });

  afterAll(async () => {
    await appPool?.end();
    await w?.close();
  });

  it("streams every decided review with headers, column order and newest first", async () => {
    const res = await get("?export=csv");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(res.headers.get("content-disposition")).toBe(
      'attachment; filename="reviews-export.csv"',
    );
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.body).toBeInstanceOf(ReadableStream);
    const text = await res.text();
    const rows = parseCsv(text);
    expect(rows.map((row) => row.review_id)).toEqual([ids.cup, ids.rejected, ids.tricky]);
    expect(text).not.toContain("buyer@example.com");
    expect(text).not.toContain("private note");
    expect(text).not.toContain("Other store.");
    expect(text).not.toContain("Still pending.");

    const list = (await (await get("")).json()) as {
      items: { id: string; verifiedBuyer: boolean; rating: number; submittedAt: string }[];
    };
    for (const item of list.items) {
      const row = rows.find((r) => r.review_id === item.id)!;
      expect(row.verified_buyer).toBe(String(item.verifiedBuyer));
      expect(row.rating).toBe(String(item.rating));
      expect(row.submitted_at).toBe(item.submittedAt);
    }
  });

  it("quotes text, neutralizes formulas and fills reply, media and helpfulness columns", async () => {
    const rows = parseCsv(await (await get("?export=csv")).text());
    const tricky = rows.find((row) => row.review_id === ids.tricky)!;
    expect(tricky).toMatchObject({
      product_id: "mug",
      product_title: "'-Blue, mug",
      state: "published",
      rating: "5",
      author_display_name: "'=HYPERLINK(1)",
      title: 'Big, "sturdy" mug',
      body: "First line.\nSecond line, with a comma.",
      reply_body: "Public thanks, friend",
      helpful_yes: "7",
      helpful_no: "2",
      media_urls: `https://reviews.example.org/v1/${encodeURIComponent(tenant.publicKey)}/media/${ids.photo}`,
    });
    expect(tricky.published_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(new Date(tricky.reply_posted_at!).getTime()).toBeGreaterThan(
      new Date(tricky.published_at!).getTime(),
    );

    const rejected = rows.find((row) => row.review_id === ids.rejected)!;
    expect(rejected).toMatchObject({
      state: "rejected",
      rating: "2",
      title: "",
      published_at: "",
      reply_body: "",
      reply_posted_at: "",
      helpful_yes: "0",
      helpful_no: "0",
      // Its published photo has no public URL while the review is offline.
      media_urls: "",
    });
    const cup = rows.find((row) => row.review_id === ids.cup)!;
    expect(cup.product_title).toBe("");
  });

  it("honors the decided filters and refuses the paging parameters", async () => {
    const only = async (query: string) =>
      parseCsv(await (await get(`?export=csv&${query}`)).text()).map((row) => row.review_id);
    expect(await only("productId=mug")).toEqual([ids.rejected, ids.tricky]);
    expect(await only("state=published")).toEqual([ids.cup, ids.tricky]);
    expect(await only("productId=mug&state=published")).toEqual([ids.tricky]);
    expect(await only("rating=3")).toEqual([ids.cup]);
    expect(await only("media=with")).toEqual([ids.rejected, ids.tricky]);
    expect(await only("productId=none")).toEqual([]);
    for (const query of ["limit=10", "offset=1", "unknown=1", "export=csv", "rating=9"]) {
      const res = await get(`?export=csv&${query}`);
      expect(res.status, query).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_command" });
    }
    const empty = await get("?export=csv", lead, other.id);
    expect(parseCsv(await empty.text()).map((row) => row.review_id)).toEqual([ids.foreign]);
  });

  it("is lead only", async () => {
    for (const actor of [moderator, agent]) {
      const res = await get("?export=csv", actor);
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "actor_not_allowed" });
    }
  });

  it("streams every decided review past the JSON export cap, newest first, each once", async () => {
    const { id } = await w.tenant();
    await seedDecidedReviews(w.pool, id, w.clock.now(), 6_000);
    // The fixture's decided reviews: every kind but the pending and the decision-less imports.
    const { rows: expected } = await w.pool.query<{ id: string }>(
      `select id from ${seedTable(id)}
       where kind not in ('pending', 'pending_reverted', 'imported_rejected', 'imported_unpublished')
       order by at desc, id desc`,
    );
    expect(expected.length).toBeGreaterThan(REVIEW_EXPORT_LIMIT);

    const res = await get("?export=csv", lead, id);
    expect(res.status).toBe(200);
    expect(parseCsv(await res.text()).map((row) => row.review_id)).toEqual(
      expected.map((row) => row.id),
    );

    const capped = await get("?export=rows", lead, id);
    expect(capped.status).toBe(413);
    expect(await capped.json()).toEqual({ error: "export_too_large" });
  }, 120_000);

  it("keeps the 413 cap on the JSON rating export", async () => {
    const res = await handler(tenant.id, lead, { exportReviewRatings: async () => null })(
      new Request("https://api.internal/v1/admin/reviews?export=ratings"),
    );
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: "export_too_large" });
  });
});
