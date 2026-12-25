import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CanonicalReviewRecord } from "../../src/domain/canonical-migration.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createCanonicalImportService } from "../../src/service/canonical-import.ts";
import { createImportService } from "../../src/service/importers.ts";
import { createWorld, DAY, type World } from "../support/world.ts";

const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");

describe("an imported review that waits for a decision", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  const canonical = (tenantId: string, overrides: Partial<CanonicalReviewRecord>) => {
    const record: CanonicalReviewRecord = {
      contract_version: "archway.migration.v1",
      entity_type: "review",
      source_system: "okendo",
      external_id: "rev_1",
      source_updated_at: "2024-03-05T10:00:00Z",
      source_created_at: "2024-03-05T10:00:00Z",
      is_deleted: false,
      product_external_id: "101",
      product_name: "Copper Kettle",
      reviewer_display_name: "Maya W.",
      reviewer_email: "maya@example.com",
      rating: 2,
      title: "Leaks",
      body: "The lid leaks when it boils.",
      status: "pending",
      sentiment: null,
      verified_buyer: false,
      tags_json: null,
      payload_json: null,
      ...overrides,
    };
    return createCanonicalImportService({
      pool: w.pool,
      clock: w.clock,
      keyring,
    }).importCanonicalNdjson(tenantId, { ndjson: JSON.stringify(record) });
  };

  const states = async (tenantId: string) => {
    const { rows } = await w.pool.query<{ state: string; written: string }>(
      `select state::text, to_char(submitted_at at time zone 'UTC', 'YYYY-MM-DD') as written
       from review where tenant_id = $1 order by author_display_name`,
      [tenantId],
    );
    return rows.map((row) => `${row.state} ${row.written}`);
  };

  /** The review stays back for the shop's 14 days, counted from now, and no longer. */
  async function expectFourteenDays(tenantId: string) {
    const start = w.clock.now().getTime();
    await w.core.sweepDeadlines(tenantId);
    expect(await states(tenantId)).toEqual(["pending 2024-03-05"]);
    w.clock.advance(start + 14 * DAY - 1000 - w.clock.now().getTime());
    expect(await w.core.sweepDeadlines(tenantId)).toEqual([]);
    w.clock.advance(1000);
    expect(await w.core.sweepDeadlines(tenantId)).toHaveLength(1);
    expect(await states(tenantId)).toEqual(["published 2024-03-05"]);
  }

  it("gets the full time from a file, however old the review is", async () => {
    const { id: tenantId } = await w.tenant();
    const importer = createImportService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      resolveProductId: () => "101",
      verifyOrderMatch: async () => false,
    });
    const file = (status: string, name: string) =>
      [
        "title,body,rating,review_date,reviewer_name,reviewer_email,product_id,curated",
        `Leaks,The lid leaks for ${name}.,2,2024-03-05 10:00:00 UTC,${name},${name}@example.com,101,${status}`,
      ].join("\n");

    await importer.importJudgemeCsv(tenantId, file("not-yet", "Maya"));

    await expectFourteenDays(tenantId);

    await importer.importJudgemeCsv(tenantId, file("ok", "Zoe"));
    const { rows } = await w.pool.query<{ at: Date }>(
      `select v.submitted_at as at from review r join review_revision v on v.review_id = r.id
       where r.tenant_id = $1 and r.author_display_name = 'Zoe'`,
      [tenantId],
    );
    expect(rows[0]!.at.toISOString()).toBe("2024-03-05T10:00:00.000Z");
  });

  it("gets the full time from a canonical record", async () => {
    const { id: tenantId } = await w.tenant();
    await canonical(tenantId, {});
    await expectFourteenDays(tenantId);
  });

  it("starts to wait when a newer record takes it back to waiting", async () => {
    const { id: tenantId } = await w.tenant();
    await canonical(tenantId, { status: "approved" });
    expect(await states(tenantId)).toEqual(["published 2024-03-05"]);

    await canonical(tenantId, { status: "pending", source_updated_at: "2024-04-01T10:00:00Z" });

    await expectFourteenDays(tenantId);
  });

  it("starts again with a changed text, but not when the same record comes again", async () => {
    const { id: tenantId } = await w.tenant();
    await canonical(tenantId, {});
    w.clock.advance(10 * DAY);
    await canonical(tenantId, { source_updated_at: "2024-04-01T10:00:00Z" });
    w.clock.advance(3 * DAY);
    await canonical(tenantId, {
      body: "The lid leaks and rattles.",
      source_updated_at: "2024-04-02T10:00:00Z",
    });
    await expectFourteenDays(tenantId);

    const { id: other } = await w.tenant();
    await canonical(other, {});
    w.clock.advance(10 * DAY);
    await canonical(other, { source_updated_at: "2024-04-01T10:00:00Z" });
    w.clock.advance(4 * DAY);
    expect(await w.core.sweepDeadlines(other)).toHaveLength(1);
  });
});
