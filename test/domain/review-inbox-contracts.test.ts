import { describe, expect, it } from "vitest";
import { isReviewExport, REVIEW_EXPORT_LIMIT } from "../../src/domain/review-export.ts";
import {
  isReplyTemplates,
  isStoredReplyTemplates,
  validReplyTemplate,
  validTemplateSet,
} from "../../src/domain/reply-templates.ts";

describe("review index download", () => {
  const row = {
    id: "3d56e0c1-8ad1-433c-ae98-51bc75b6771a",
    productId: "42",
    subjectKind: "product",
    rating: 1,
    revisionN: 2,
    state: "unpublished",
    submittedAt: new Date(0),
  };
  it("accepts a full file and refuses truncation or duplicate IDs", () => {
    const full = Array.from({ length: REVIEW_EXPORT_LIMIT }, (_, i) => ({
      ...row,
      id: row.id.slice(0, -12) + i.toString().padStart(12, "0"),
    }));
    expect(isReviewExport(full)).toBe(true);
    expect(isReviewExport([...full, row])).toBe(false);
    expect(isReviewExport([row, { ...row, id: row.id.toUpperCase() }])).toBe(false);
  });
  it.each([
    { note: "private" },
    { email: "buyer@example.invalid" },
    { productId: "bad id" },
    { subjectKind: "store" },
    { state: "pending" },
    { revisionN: 0 },
    { rating: 6 },
    { submittedAt: new Date(NaN) },
  ])("rejects malformed data or a private field %j", (fields) => {
    expect(isReviewExport([{ ...row, ...fields }])).toBe(false);
  });
});

it("permits a prior lint violation only on read and keeps private fields out", () => {
  const item = { name: "Shipping", body: "Te demandaremos.", channel: "private" };
  const library = { canManage: true, version: 7, templates: [item] };
  expect(isStoredReplyTemplates(library)).toBe(true);
  expect(isReplyTemplates(library)).toBe(false);
  expect(validTemplateSet(library)).toBe(false);
  for (const invalid of [
    { ...library, updatedBy: "staff" },
    { ...library, version: -1 },
    { ...library, templates: [item, item] },
    ...[
      { body: "buyer@example.org" },
      { body: "{{email}}" },
      { recipient: "buyer" },
      { channel: "both" },
      { name: "buyer@example.org" },
    ].map((fields) => ({ ...library, templates: [{ ...item, ...fields }] })),
  ])
    expect(isStoredReplyTemplates(invalid)).toBe(false);
});

it("accepts static reply templates and rejects invalid text or extra response fields", () => {
  const draft = { name: "Refund", body: "Thank you for letting us know.", channel: "private" };
  const data = { version: 1, templates: [draft], canManage: false };
  expect(isReplyTemplates(data)).toBe(true);
  expect(isReplyTemplates({ ...data, updatedBy: "other" })).toBe(false);
  expect(validReplyTemplate({ ...draft, name: "\ud800" })).toBe(false);
  expect(validReplyTemplate({ ...draft, recipient: "shopper" })).toBe(false);
});
