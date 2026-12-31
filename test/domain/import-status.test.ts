import { describe, expect, it } from "vitest";
import {
  CANONICAL_MIGRATION_CONTRACT_VERSION,
  parseCanonicalReviewInput,
  type CanonicalReviewRecord,
} from "../../src/domain/canonical-migration.ts";
import {
  normalizeJudgemeRecord,
  normalizeOkendoRecord,
  normalizeYotpoRecord,
} from "../../src/domain/csv-vendors.ts";
import {
  ARCHIVED_IMPORT_STATUSES,
  classifyImportStatus,
  DELETED_IMPORT_STATUSES,
  EXPLICIT_PENDING_IMPORT_STATUSES,
  HIDDEN_IMPORT_STATUSES,
  PUBLISHED_IMPORT_STATUSES,
  REJECTED_IMPORT_STATUSES,
  resolveCanonicalImportStatus,
} from "../../src/domain/import-status.ts";
import { heldBackAs } from "../../src/domain/publication.ts";

function canonicalRecord(overrides: Partial<CanonicalReviewRecord> = {}): CanonicalReviewRecord {
  return {
    contract_version: CANONICAL_MIGRATION_CONTRACT_VERSION,
    entity_type: "review",
    source_system: "okendo",
    external_id: "rev_parity_1",
    source_updated_at: "2026-10-01T12:00:00Z",
    source_created_at: "2026-09-20T08:00:00Z",
    is_deleted: false,
    product_external_id: "101",
    product_name: "Copper Kettle",
    reviewer_display_name: "Jamie P.",
    reviewer_email: "jamie@example.test",
    rating: 2,
    title: "Lid rattles",
    body: "The lid rattles when boiling.",
    status: "approved",
    sentiment: null,
    verified_buyer: false,
    tags_json: null,
    payload_json: null,
    ...overrides,
  };
}

describe("import moderation & visibility status single source of truth", () => {
  it("keeps every held-back, unknown, empty, and explicit-pending label offline in exact parity across Judge.me, Okendo, Yotpo, and canonical NDJSON", () => {
    const cases: ReadonlyArray<readonly [string, "rejected" | "archived" | "hidden" | null]> = [
      ...REJECTED_IMPORT_STATUSES.map((s) => [s, "rejected"] as const),
      ...ARCHIVED_IMPORT_STATUSES.map((s) => [s, "archived"] as const),
      ...HIDDEN_IMPORT_STATUSES.map((s) => [s, "hidden"] as const),
      ...EXPLICIT_PENDING_IMPORT_STATUSES.map((s) => [s, null] as const),
      ["", "hidden"],
      ["mystery_vendor_hold", "hidden"],
      ["0", "hidden"],
      ["no", "hidden"],
    ];

    for (const [status, expectedHold] of cases) {
      const judgeme = normalizeJudgemeRecord({
        id: "jm-1",
        product_id: "101",
        rating: "2",
        body: "Rattles",
        review_date: "2026-09-20 08:00:00 UTC",
        status,
      });
      const okendo = normalizeOkendoRecord({
        reviewid: "ok-1",
        productid: "101",
        rating: "2",
        body: "Rattles",
        datecreated: "2026-09-20T08:00:00Z",
        status,
      });
      const yotpo = normalizeYotpoRecord({
        review_id: "yo-1",
        product_id: "101",
        review_score: "2",
        review_content: "Rattles",
        review_creation_date: "2026-09-20T08:00:00Z",
        review_status: status,
      });
      const canonical = parseCanonicalReviewInput(canonicalRecord({ status }));

      expect(judgeme, `judgeme:${status}`).not.toBeNull();
      expect(okendo, `okendo:${status}`).not.toBeNull();
      expect(yotpo, `yotpo:${status}`).not.toBeNull();
      expect(canonical.ok, `canonical:${status}`).toBe(true);

      // None of these may EVER leak live as published.
      expect(judgeme!.sourceStatus, `judgeme:${status}`).not.toBe("published");
      expect(okendo!.sourceStatus, `okendo:${status}`).not.toBe("published");
      expect(yotpo!.sourceStatus, `yotpo:${status}`).not.toBe("published");
      if (canonical.ok) {
        expect(canonical.value.targetState, `canonical:${status}`).toBe("pending");
        expect(canonical.value.heldBackAs, `canonical:${status}`).toBe(expectedHold);
      }

      // Guarded CSV importers and canonical NDJSON agree on every heldBackAs mark.
      expect(heldBackAs(judgeme!.sourceStatus), `judgeme hold:${status}`).toBe(expectedHold);
      expect(heldBackAs(okendo!.sourceStatus), `okendo hold:${status}`).toBe(expectedHold);
      expect(heldBackAs(yotpo!.sourceStatus), `yotpo hold:${status}`).toBe(expectedHold);
    }
  });

  it("preserves heldBackAs on deleted+held-back canonical records (e64e4628 regression guard)", () => {
    for (const [status, expectedHold] of [
      ["spam", "hidden"],
      ["hidden", "hidden"],
      ["flagged", "hidden"],
      ["unpublished", "hidden"],
      ["rejected", "rejected"],
      ["declined", "rejected"],
      ["archived", "archived"],
      ["unknown_hold", "hidden"],
      ["", "hidden"],
    ] as const) {
      const parsed = parseCanonicalReviewInput(
        canonicalRecord({ status, is_deleted: true, rating: null, body: null }),
      );
      expect(parsed.ok, `${status}+deleted`).toBe(true);
      if (parsed.ok) {
        expect(parsed.value.isDeleted, `${status}+deleted`).toBe(true);
        expect(parsed.value.targetState, `${status}+deleted`).toBe("unpublished");
        expect(parsed.value.heldBackAs, `${status}+deleted`).toBe(expectedHold);
      }
    }

    // Pure deletion tombstones without a separate hold do not invent or clear an existing hold.
    for (const tombstone of DELETED_IMPORT_STATUSES) {
      expect(resolveCanonicalImportStatus(tombstone, true)).toEqual({
        isDeleted: true,
        targetState: "unpublished",
        heldBackAs: null,
      });
    }
  });

  it("only publishes explicit approval statuses and never lets Yotpo Published=true override a held review_status", () => {
    for (const approved of PUBLISHED_IMPORT_STATUSES) {
      expect(classifyImportStatus(approved)).toEqual({ kind: "published" });
      const parsed = parseCanonicalReviewInput(canonicalRecord({ status: approved }));
      expect(parsed.ok).toBe(true);
      if (parsed.ok) {
        expect(parsed.value.targetState).toBe("published");
        expect(parsed.value.heldBackAs).toBeNull();
      }
    }

    // Yotpo Published=true with a pending or spam Review Status must still stay offline (#63 / #91).
    const yotpoPending = normalizeYotpoRecord({
      review_id: "yo-2",
      product_id: "101",
      review_score: "5",
      review_content: "Great",
      review_creation_date: "2026-09-20T08:00:00Z",
      published: "true",
      review_status: "pending",
    });
    expect(yotpoPending?.sourceStatus).toBe("pending");

    const yotpoSpam = normalizeYotpoRecord({
      review_id: "yo-3",
      product_id: "101",
      review_score: "5",
      review_content: "Great",
      review_creation_date: "2026-09-20T08:00:00Z",
      published: "true",
      review_status: "spam",
    });
    expect(yotpoSpam?.sourceStatus).toBe("hidden");
  });
});
