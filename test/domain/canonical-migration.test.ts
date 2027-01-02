import { describe, expect, it } from "vitest";
import {
  CANONICAL_MIGRATION_CONTRACT_VERSION,
  parseCanonicalNdjson,
  parseCanonicalReviewInput,
  parseCanonicalTimestamp,
  shouldApplyCanonicalUpdate,
  validateCanonicalMigrationRecord,
  type CanonicalCustomerRecord,
  type CanonicalEventRecord,
  type CanonicalOrderRecord,
  type CanonicalReviewRecord,
  type CanonicalSubscriptionRecord,
  type CanonicalTicketRecord,
} from "../../src/domain/canonical-migration.ts";

function sampleReview(overrides: Partial<CanonicalReviewRecord> = {}): CanonicalReviewRecord {
  return {
    contract_version: CANONICAL_MIGRATION_CONTRACT_VERSION,
    entity_type: "review",
    source_system: "okendo",
    external_id: "rev_1001",
    source_updated_at: "2026-10-01 12:34:56+00",
    source_created_at: "2026-09-20T08:15:30Z",
    is_deleted: false,
    product_external_id: "prod_kettle_1",
    product_name: "Northstar Copper Kettle",
    reviewer_display_name: "Jamie P.",
    reviewer_email: "jamie@northstar-example.test",
    rating: 5,
    title: "Boils fast",
    body: "Even pour and sturdy handle.",
    status: "approved",
    sentiment: "positive",
    verified_buyer: true,
    tags_json: '["verified","repeat"]',
    payload_json: '{"channel":"email"}',
    ...overrides,
  };
}

function sampleOrder(): CanonicalOrderRecord {
  return {
    contract_version: CANONICAL_MIGRATION_CONTRACT_VERSION,
    entity_type: "order",
    source_system: "shopify",
    external_id: "ord_1",
    source_updated_at: "2026-10-01T12:00:00Z",
    source_created_at: "2026-10-01T11:00:00Z",
    is_deleted: false,
    order_number: 1042,
    order_name: "#1042",
    customer_external_id: "cust_1",
    email: "buyer@northstar-example.test",
    currency: "USD",
    subtotal_minor: 4500,
    tax_minor: 360,
    shipping_minor: 500,
    discount_minor: 0,
    total_minor: 5360,
    financial_status: "paid",
    fulfillment_status: "fulfilled",
    cancelled_at: null,
    closed_at: "2026-10-02 10:00:00+00",
    tags: "vip",
    note: null,
    payload_json: { gateway: "shopify_payments" },
  };
}

function sampleCustomer(source: "shopify" | "klaviyo"): CanonicalCustomerRecord {
  return {
    contract_version: CANONICAL_MIGRATION_CONTRACT_VERSION,
    entity_type: "customer",
    source_system: source,
    external_id: "cust_1",
    source_updated_at: "2026-10-01T12:00:00Z",
    source_created_at: "2026-01-01T00:00:00Z",
    is_deleted: false,
    email: "buyer@northstar-example.test",
    phone: null,
    first_name: "Jamie",
    last_name: "Patel",
    accepts_email_marketing: true,
    accepts_sms_marketing: false,
    orders_count: 3,
    total_spent_minor: 14500,
    currency: "USD",
    tags: null,
    default_address_json: '{"country":"US"}',
    payload_json: null,
  };
}

function sampleEvent(): CanonicalEventRecord {
  return {
    contract_version: CANONICAL_MIGRATION_CONTRACT_VERSION,
    entity_type: "event",
    source_system: "klaviyo",
    external_id: "evt_1",
    source_updated_at: "2026-10-01T12:00:00Z",
    source_created_at: "2026-10-01T12:00:00Z",
    is_deleted: false,
    event_name: "Placed Order",
    metric_external_id: "met_1",
    person_external_id: "per_1",
    campaign_external_id: null,
    flow_external_id: "flow_1",
    flow_message_external_id: null,
    occurred_at: "2026-10-01 12:00:00+00",
    value_amount: "45.00",
    properties_json: { currency: "USD" },
  };
}

function sampleSubscription(): CanonicalSubscriptionRecord {
  return {
    contract_version: CANONICAL_MIGRATION_CONTRACT_VERSION,
    entity_type: "subscription",
    source_system: "recharge",
    external_id: "sub_1",
    source_updated_at: "2026-10-01T12:00:00Z",
    source_created_at: "2026-08-01T12:00:00Z",
    is_deleted: false,
    customer_external_id: "cust_1",
    address_external_id: "addr_1",
    email: "buyer@northstar-example.test",
    status: "active",
    sku: "ROAST-12OZ",
    product_title: "Pinecone Whole Bean",
    variant_title: "12oz",
    quantity: 1,
    price_minor: 1800,
    currency: "USD",
    charge_interval_frequency: 30,
    order_interval_unit: "day",
    next_charge_scheduled_at: "2026-11-01 00:00:00+00",
    cancelled_at: null,
    cancellation_reason: null,
    payload_json: null,
  };
}

function sampleTicket(): CanonicalTicketRecord {
  return {
    contract_version: CANONICAL_MIGRATION_CONTRACT_VERSION,
    entity_type: "ticket",
    source_system: "gorgias",
    external_id: "tkt_1",
    source_updated_at: "2026-10-01T12:00:00Z",
    source_created_at: "2026-09-30T12:00:00Z",
    is_deleted: false,
    customer_external_id: "cust_1",
    customer_email: "buyer@northstar-example.test",
    subject: "Shipping update",
    channel: "email",
    status: "closed",
    priority: "normal",
    assignee_email: "support@northstar-example.test",
    tags_json: ["shipping", "resolved"],
    closed_at: "2026-10-01 11:30:00+00",
    last_message_at: "2026-10-01 11:25:00+00",
    payload_json: "{}",
  };
}

describe("archway.migration.v1 timestamp parsing", () => {
  it("parses BigQuery, PostgreSQL, DuckDB and RFC 3339 timestamps into exact UTC", () => {
    expect(parseCanonicalTimestamp("2026-10-01T12:34:56Z")?.isoMicros).toBe(
      "2026-10-01T12:34:56.000000Z",
    );
    expect(parseCanonicalTimestamp("2026-10-01 12:34:56+00")?.isoMicros).toBe(
      "2026-10-01T12:34:56.000000Z",
    );
    expect(parseCanonicalTimestamp("2026-10-01 12:34:56+00:00")?.isoMicros).toBe(
      "2026-10-01T12:34:56.000000Z",
    );
    expect(parseCanonicalTimestamp("2026-10-01 12:34:56+0000")?.isoMicros).toBe(
      "2026-10-01T12:34:56.000000Z",
    );
    expect(parseCanonicalTimestamp("2026-10-01 07:34:56-05")?.isoMicros).toBe(
      "2026-10-01T12:34:56.000000Z",
    );
    expect(parseCanonicalTimestamp("2026-10-01 18:04:56+05:30")?.isoMicros).toBe(
      "2026-10-01T12:34:56.000000Z",
    );
    expect(parseCanonicalTimestamp("2026-10-01 12:34:56.5+00")?.isoMicros).toBe(
      "2026-10-01T12:34:56.500000Z",
    );
    expect(parseCanonicalTimestamp("2026-10-01T12:34:56.123456Z")?.isoMicros).toBe(
      "2026-10-01T12:34:56.123456Z",
    );
    expect(parseCanonicalTimestamp("2026-10-01 12:34:56")?.isoMicros).toBe(
      "2026-10-01T12:34:56.000000Z",
    );

    const a = parseCanonicalTimestamp("2026-10-01T12:34:56.123456Z")!;
    const b = parseCanonicalTimestamp("2026-10-01T12:34:56.123457Z")!;
    expect(b.epochMicros - a.epochMicros).toBe(1n);
  });

  it("rejects non-matching patterns, calendar rollovers, and invalid offsets", () => {
    for (const bad of [
      "",
      "2026-10-01",
      "2026-10-01T12:34:56z",
      "2026-02-30T12:00:00Z",
      "2026-13-01T12:00:00Z",
      "2026-10-01T24:00:00Z",
      "2026-10-01T12:60:00Z",
      "2026-10-01T12:00:60Z",
      "2026-10-01T12:00:00+24:00",
      "2026-10-01T12:00:00+00:60",
      "not-a-timestamp",
    ]) {
      expect(parseCanonicalTimestamp(bad), bad).toBeNull();
    }
  });
});

describe("archway.migration.v1 Draft 2020-12 schema validator", () => {
  it("accepts all six canonical entity types with exact source_system pairings", () => {
    for (const record of [
      sampleOrder(),
      sampleCustomer("shopify"),
      sampleCustomer("klaviyo"),
      sampleEvent(),
      sampleSubscription(),
      sampleTicket(),
      sampleReview(),
    ]) {
      const res = validateCanonicalMigrationRecord(record);
      expect(res.ok, `${record.entity_type}:${record.source_system}`).toBe(true);
    }
  });

  it("enforces contract_version, additionalProperties: false, required keys, and source_system pairings", () => {
    expect(
      validateCanonicalMigrationRecord({ ...sampleReview(), contract_version: "archway.v2" }),
    ).toMatchObject({ ok: false, error: { field: "contract_version" } });

    const withExtra = {
      ...sampleReview(),
      "secret@pii.example": "should-not-leak",
    };
    const extraRes = validateCanonicalMigrationRecord(withExtra);
    expect(extraRes).toMatchObject({ ok: false, error: { field: "$additional" } });
    expect(JSON.stringify(extraRes)).not.toContain("secret@pii.example");
    expect(JSON.stringify(extraRes)).not.toContain("should-not-leak");

    const missingBody: Record<string, unknown> = { ...sampleReview() };
    delete missingBody.body;
    expect(validateCanonicalMigrationRecord(missingBody)).toMatchObject({
      ok: false,
      error: { field: "body" },
    });

    expect(
      validateCanonicalMigrationRecord({ ...sampleReview(), source_system: "trustpilot" }),
    ).toMatchObject({ ok: false, error: { field: "source_system" } });

    expect(
      validateCanonicalMigrationRecord({ ...sampleOrder(), source_system: "klaviyo" }),
    ).toMatchObject({ ok: false, error: { field: "source_system" } });

    expect(validateCanonicalMigrationRecord({ ...sampleReview(), external_id: "" })).toMatchObject({
      ok: false,
      error: { field: "external_id" },
    });
  });

  it("enforces nullableInteger, nullableNumber, nullableBoolean, nullableJsonObject (rejecting arrays), and nullableJsonArray", () => {
    expect(validateCanonicalMigrationRecord({ ...sampleReview(), rating: 4.5 })).toMatchObject({
      ok: false,
      error: { field: "rating" },
    });
    expect(
      validateCanonicalMigrationRecord({ ...sampleReview(), rating: "5" as unknown as number }),
    ).toMatchObject({ ok: false, error: { field: "rating" } });

    expect(
      validateCanonicalMigrationRecord({
        ...sampleReview(),
        verified_buyer: "true" as unknown as boolean,
      }),
    ).toMatchObject({ ok: false, error: { field: "verified_buyer" } });

    // nullableJsonObject strictly rejects arrays (both literal arrays and JSON-encoded array strings).
    expect(
      validateCanonicalMigrationRecord({
        ...sampleReview(),
        payload_json: [] as unknown as Record<string, unknown>,
      }),
    ).toMatchObject({ ok: false, error: { field: "payload_json" } });
    expect(
      validateCanonicalMigrationRecord({ ...sampleReview(), payload_json: "[1,2,3]" }),
    ).toMatchObject({ ok: false, error: { field: "payload_json" } });
    expect(
      validateCanonicalMigrationRecord({ ...sampleReview(), payload_json: "{not-json" }),
    ).toMatchObject({ ok: false, error: { field: "payload_json" } });
    expect(
      validateCanonicalMigrationRecord({ ...sampleReview(), payload_json: { ok: true } }),
    ).toMatchObject({ ok: true });

    // nullableJsonArray strictly rejects objects.
    expect(
      validateCanonicalMigrationRecord({
        ...sampleReview(),
        tags_json: {} as unknown as readonly unknown[],
      }),
    ).toMatchObject({ ok: false, error: { field: "tags_json" } });
    expect(
      validateCanonicalMigrationRecord({ ...sampleReview(), tags_json: '{"a":1}' }),
    ).toMatchObject({ ok: false, error: { field: "tags_json" } });
    expect(
      validateCanonicalMigrationRecord({ ...sampleReview(), tags_json: ["a", "b"] }),
    ).toMatchObject({ ok: true });

    // nullableNumber accepts finite numbers, decimal strings, and null; rejects non-numeric strings.
    expect(
      validateCanonicalMigrationRecord({ ...sampleEvent(), value_amount: 12.75 }),
    ).toMatchObject({ ok: true });
    expect(
      validateCanonicalMigrationRecord({ ...sampleEvent(), value_amount: null }),
    ).toMatchObject({
      ok: true,
    });
    expect(
      validateCanonicalMigrationRecord({ ...sampleEvent(), value_amount: "not-a-number" }),
    ).toMatchObject({ ok: false, error: { field: "value_amount" } });
  });
});

describe("canonical review normalization, watermark guard, and NDJSON parser", () => {
  it("stores a Shopify product GID as its number, as the CSV importers do", () => {
    const parsed = parseCanonicalReviewInput({
      ...sampleReview(),
      product_external_id: "gid://shopify/Product/8123",
    });
    expect(parsed.ok && parsed.value.productId).toBe("8123");
    const other = parseCanonicalReviewInput({
      ...sampleReview(),
      product_external_id: "gid://shopify/Collection/8123",
    });
    expect(other.ok && other.value.productId).toBe("gid://shopify/Collection/8123");
  });

  it("normalizes review fields, import_key, FTC 16 CFR 465 fields, and sparse soft-delete tombstones", () => {
    const okRes = parseCanonicalReviewInput(sampleReview());
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(okRes.value.importKey).toBe("okendo:rev_1001");
      expect(okRes.value.verifiedBuyer).toBe(true);
      expect(okRes.value.targetState).toBe("published");
      expect(okRes.value.sourceCreatedAt?.isoMicros).toBe("2026-09-20T08:15:30.000000Z");
      expect(okRes.value.sourceUpdatedAt?.isoMicros).toBe("2026-10-01T12:34:56.000000Z");
    }

    const sparseDeleted = parseCanonicalReviewInput(
      sampleReview({ is_deleted: true, rating: null, body: null, title: null, status: "approved" }),
    );
    expect(sparseDeleted.ok).toBe(true);
    if (sparseDeleted.ok) {
      expect(sparseDeleted.value.isDeleted).toBe(true);
      expect(sparseDeleted.value.targetState).toBe("unpublished");
      expect(sparseDeleted.value.content).toBeNull();
    }

    const activeMissingBody = parseCanonicalReviewInput(sampleReview({ body: null }));
    expect(activeMissingBody).toMatchObject({ ok: false, error: { field: "body" } });

    const outOfRangeRating = parseCanonicalReviewInput(sampleReview({ rating: 6 }));
    expect(outOfRangeRating).toMatchObject({ ok: false, error: { field: "rating" } });
  });

  it("enforces monotonic source_updated_at watermark and protects live moderation & erasures", () => {
    const t1 = parseCanonicalTimestamp("2026-10-01T10:00:00.000000Z")!.epochMicros;
    const t2 = parseCanonicalTimestamp("2026-10-02T10:00:00.000000Z")!.epochMicros;
    const t3 = parseCanonicalTimestamp("2026-10-03T10:00:00.000000Z")!.epochMicros;
    const tMod = parseCanonicalTimestamp("2026-12-01T09:00:00.000000Z")!.epochMicros;

    // Equal watermark -> false
    expect(
      shouldApplyCanonicalUpdate(
        { state: "published", sourceUpdatedAtMicros: t2, updatedAtMicros: t2 },
        t2,
      ),
    ).toBe(false);
    // Older watermark -> false
    expect(
      shouldApplyCanonicalUpdate(
        { state: "published", sourceUpdatedAtMicros: t2, updatedAtMicros: t2 },
        t1,
      ),
    ).toBe(false);
    // Null incoming watermark -> false
    expect(
      shouldApplyCanonicalUpdate(
        { state: "published", sourceUpdatedAtMicros: t2, updatedAtMicros: t2 },
        null,
      ),
    ).toBe(false);
    // Newer watermark -> true
    expect(
      shouldApplyCanonicalUpdate(
        { state: "published", sourceUpdatedAtMicros: t2, updatedAtMicros: t2 },
        t3,
      ),
    ).toBe(true);
    // Locally moderated at newer updated_at -> false even if incoming > old source_updated_at
    expect(
      shouldApplyCanonicalUpdate(
        { state: "unpublished", sourceUpdatedAtMicros: t2, updatedAtMicros: tMod },
        t3,
      ),
    ).toBe(false);
    // Erased review -> never resurrected
    expect(
      shouldApplyCanonicalUpdate(
        { state: "erased", sourceUpdatedAtMicros: t1, updatedAtMicros: t1 },
        tMod,
      ),
    ).toBe(false);
  });

  it("parses NDJSON lines with BOM/CRLF, isolates malformed JSON, and enforces batch limits", () => {
    const ndjson = `\uFEFF${JSON.stringify(sampleReview())}\r\n\n{not valid json\n${JSON.stringify(sampleOrder())}\n`;
    const parsed = parseCanonicalNdjson(ndjson);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.items).toHaveLength(3);
      expect(parsed.items[0]).toMatchObject({ index: 0, line: 1, ok: true });
      expect(parsed.items[1]).toMatchObject({
        index: 1,
        line: 3,
        ok: false,
        error: { code: "malformed_json" },
      });
      expect(parsed.items[2]).toMatchObject({ index: 2, line: 4, ok: true });
    }

    const tooMany = parseCanonicalNdjson(ndjson, { maxRecords: 2 });
    expect(tooMany).toEqual({ ok: false, code: "batch_limit_exceeded", maxRecords: 2 });
  });
});
