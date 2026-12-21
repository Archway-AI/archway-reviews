import { describe, expect, it } from "vitest";
import {
  checkEvidence,
  clipText,
  displayEvidence,
  isDisplayEvidence,
  MAX_EVIDENCE_DISPLAY_CHARS,
  MAX_NOTE_CHARS,
} from "../../src/domain/reasons.ts";

const ctx = { text: "A review.", flags: [] };

describe("decision note maximum", () => {
  it("accepts a note at the maximum and refuses one character more", () => {
    expect(checkEvidence("fake", { kind: "note", text: "x".repeat(MAX_NOTE_CHARS) }, ctx)).toEqual({
      ok: true,
    });
    expect(
      checkEvidence("fake", { kind: "note", text: "x".repeat(MAX_NOTE_CHARS + 1) }, ctx),
    ).toEqual({ ok: false, error: "note_too_long" });
  });
});

describe("clipText", () => {
  it("never splits a surrogate pair", () => {
    expect(clipText("ab😀", 3)).toBe("ab");
    expect(clipText("ab😀", 4)).toBe("ab😀");
    expect(clipText("abc", 2)).toBe("ab");
  });
});

describe("displayEvidence", () => {
  it("leaves evidence within the limit as stored", () => {
    const note = { kind: "note", text: "x".repeat(MAX_EVIDENCE_DISPLAY_CHARS) };
    expect(displayEvidence(note)).toEqual(note);
    expect(displayEvidence({ kind: "flag", flagId: "f-1" })).toEqual({
      kind: "flag",
      flagId: "f-1",
    });
    expect(displayEvidence(null)).toBeNull();
  });

  it("clips a long legacy note or quote and marks it truncated", () => {
    expect(
      displayEvidence({ kind: "note", text: `${"x".repeat(MAX_EVIDENCE_DISPLAY_CHARS - 1)}😀` }),
    ).toEqual({
      kind: "note",
      text: "x".repeat(MAX_EVIDENCE_DISPLAY_CHARS - 1),
      truncated: true,
    });
    expect(displayEvidence({ kind: "span", quote: "評".repeat(2_100_000) })).toEqual({
      kind: "span",
      quote: "評".repeat(MAX_EVIDENCE_DISPLAY_CHARS),
      truncated: true,
    });
  });

  it("replaces other oversized evidence with its kind", () => {
    expect(displayEvidence({ kind: "legacy", blob: "x".repeat(100_000) })).toEqual({
      kind: "legacy",
      truncated: true,
    });
    expect(displayEvidence(["x".repeat(100_000)])).toEqual({ truncated: true });
  });

  it("bounds a legacy scalar string", () => {
    expect(displayEvidence("short")).toBe("short");
    expect(displayEvidence("x".repeat(2_100_000))).toEqual({
      kind: "note",
      text: "x".repeat(MAX_EVIDENCE_DISPLAY_CHARS),
      truncated: true,
    });
    const multibyte = displayEvidence("評".repeat(2_100_000));
    expect(multibyte).toEqual({
      kind: "note",
      text: "評".repeat(MAX_EVIDENCE_DISPLAY_CHARS),
      truncated: true,
    });
    expect(Buffer.byteLength(JSON.stringify(multibyte))).toBeLessThanOrEqual(32 * 1024);
  });

  it("bounds large arrays and objects and leaves scalars alone", () => {
    for (const big of [
      Array.from({ length: 50_000 }, (_, i) => i),
      Object.fromEntries(Array.from({ length: 5_000 }, (_, i) => [`k${i}`, "評".repeat(10)])),
    ]) {
      const shown = displayEvidence(big);
      expect(shown).toEqual({ truncated: true });
      expect(Buffer.byteLength(JSON.stringify(shown))).toBeLessThanOrEqual(32 * 1024);
    }
    expect(displayEvidence(42)).toBe(42);
    expect(displayEvidence(true)).toBe(true);
  });

  it("replaces small unsupported legacy objects and arrays with a marker", () => {
    expect(displayEvidence({ kind: "legacy", blob: "old" })).toEqual({
      kind: "legacy",
      truncated: true,
    });
    expect(displayEvidence([1, 2])).toEqual({ truncated: true });
    expect(displayEvidence({ kind: "hunch" })).toEqual({ truncated: true });
    expect(displayEvidence({ blob: "old" })).toEqual({ truncated: true });
  });

  it("replaces recognized kinds with unexpected fields by a clean marker", () => {
    expect(displayEvidence({ kind: "flag", flagId: "f1", truncated: "invalid" })).toEqual({
      kind: "flag",
      truncated: true,
    });
    expect(displayEvidence({ kind: "span", quote: "q", truncated: false })).toEqual({
      kind: "span",
      truncated: true,
    });
    expect(displayEvidence({ kind: "erased", text: "n" })).toEqual({
      kind: "erased",
      truncated: true,
    });
    expect(displayEvidence({ kind: "legacy", truncated: true, blob: 1 })).toEqual({
      kind: "legacy",
      truncated: true,
    });
  });

  it("never serializes a deeply nested unexpected field", () => {
    let deep: unknown = [];
    for (let i = 0; i < 3_000; i++) deep = [deep];
    let shown: unknown;
    expect(() => {
      shown = displayEvidence({ kind: "note", text: "ok", extra: deep });
    }).not.toThrow();
    expect(shown).toEqual({ kind: "note", truncated: true });
    expect(isDisplayEvidence(shown)).toBe(true);
  });
});

describe("isDisplayEvidence", () => {
  const long = "評".repeat(2_100_000);
  it.each([
    null,
    "short",
    long,
    42,
    true,
    { kind: "flag", flagId: "f-1" },
    { kind: "flag", flagId: "f".repeat(40_000) },
    { kind: "span", quote: "q" },
    { kind: "span", quote: long },
    { kind: "note", text: "n" },
    { kind: "note", text: long },
    { kind: "note", text: "n", extra: "x".repeat(40_000) },
    { kind: "flag", flagId: "f1", truncated: "invalid" },
    { kind: "span", quote: "q", truncated: true },
    { kind: "erased" },
    { kind: "legacy", blob: "x".repeat(100_000) },
    { kind: "k".repeat(33), blob: "x".repeat(100_000) },
    Array.from({ length: 50_000 }, (_, i) => i),
    { kind: "legacy", blob: "old" },
    [1, 2],
    { kind: "hunch" },
    { kind: "flag" },
    { kind: "note", text: 5 },
    { kind: "erased", text: "n" },
    { truncated: true, blob: "x" },
    ["x"],
    {},
  ])("accepts what displayEvidence shows for %#", (stored) => {
    expect(isDisplayEvidence(displayEvidence(stored))).toBe(true);
  });

  it.each([
    undefined,
    Number.NaN,
    "x".repeat(MAX_EVIDENCE_DISPLAY_CHARS + 1),
    { kind: "hunch" },
    { kind: "flag" },
    { kind: "flag", flagId: "" },
    { kind: "note", text: 5 },
    { kind: "note", text: "n", truncated: false },
    { kind: "span", quote: "x".repeat(MAX_EVIDENCE_DISPLAY_CHARS + 1) },
    { kind: "erased", text: "n" },
    { truncated: true, blob: "x" },
    ["x"],
    { kind: "flag", flagId: "f1", truncated: "invalid" },
    { kind: "flag", flagId: "f1", extra: 1 },
    { kind: "flag", flagId: "f".repeat(MAX_EVIDENCE_DISPLAY_CHARS + 1) },
    { kind: "span", quote: "q", extra: 1 },
    { kind: "note", text: "n", extra: 1 },
    { kind: "note", text: "n", truncated: true, extra: 1 },
    { kind: "erased", extra: 1 },
    { truncated: true, extra: 1 },
    { kind: "note", truncated: true, extra: 1 },
    { kind: "hunch", truncated: true },
  ])("rejects %#", (value) => {
    expect(isDisplayEvidence(value)).toBe(false);
  });
});
