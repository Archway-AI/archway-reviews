import { describe, expect, it } from "vitest";
import { scanStringForRawSecrets as scanKit } from "../../src/domain/config-kit/secrets.ts";
import { scanValueForRawSecrets } from "../../src/domain/config-v1.ts";

const long = (piece: string, length: number) =>
  piece.repeat(Math.ceil(length / piece.length)).slice(0, length);
const found = (value: string) => scanValueForRawSecrets({ title: value }).map((i) => i.code);

describe("the secret scan of the settings", () => {
  // Each took between 4 seconds and minutes. The sizes let a slow pattern fail instead of hang.
  it.each([
    ["words with dots", long("a.", 200_000)],
    ["words with hyphens", long("a-", 200_000)],
    ["a key header and spaces", `${"-----"}BEGIN${" ".repeat(4_000)}`],
    ["token starts", long("eyJ-", 150_000)],
    ["bearer words", long("Bearer aaaaaaaaaaaaa ", 500_000)],
    ["basic words", long("Basic aaaaaaaaaaaaa ", 500_000)],
    ["hyphenated words after basic", `Basic ${long("ab-", 500_000)}!`],
    ["parts of a provider key", long(" sk-abcdefghijkl-abcdefghijkl-abcdefghijkl-", 500_000)],
    ["one long provider key", `sk-${"a".repeat(500_000)}`],
    ["key headers without an end", long(`${"-----"}BEGIN A PRIVATE KE `, 500_000)],
    ["two token parts", `eyJ${"a".repeat(250_000)}.eyJ${"-".repeat(250_000)}`],
    ["token parts without an end", long(".eyJaaaaaaaa", 500_000)],
    ["an address without an end", `a://${long("a:", 500_000)}`],
  ])("reads a long text once: %s", (_, text) => {
    const start = performance.now();
    scanValueForRawSecrets({ title: text });
    expect(performance.now() - start).toBeLessThan(1_500);
  });

  it.each([
    "sk-ii-facial-treatment-essence",
    "sk-ii-facial-treatment-essence-230ml",
    "Our basic skincare-routine-set",
    "A basic 2-step-cleanser-and-toner",
    "Basic moisturizing cream 50ml",
    "ring bearer pillow-with-satin-ribbon",
    "https://shop.example/a:b/c@2x.png",
  ])("lets shop text through: %s", (text) => {
    expect(found(text)).toEqual([]);
  });

  it("takes a secret reference that starts with a slash", () => {
    expect(scanValueForRawSecrets({ ref: { $secretRef: "vault:/secret/reviews" } })).toEqual([]);
  });

  const mixed = "a1B2c3D4e5F6g7H8i9J0k1L2";
  it.each([
    ["a provider key", ["sk", mixed].join("-")],
    ["a provider key with a project", ["sk", "proj", `${mixed}-x_y`].join("-")],
    ["a provider key with a version", ["sk", "or", "v1", mixed.toLowerCase()].join("-")],
    ["a private key", `${"-----"}BEGIN RSA PRIVATE KEY${"-----"}`],
    ["a private key without a type", `${"-----"}BEGIN PRIVATE KEY${"-----"}`],
    ["a signed token", ["eyJhbGciOiJI", "eyJzdWIiOiIx", "c2lnbmF0dXJl"].join(".")],
    ["a signed token in a text", `x-${["eyJhbGciOiJI", "eyJzdWIiOiIx", "c2lnbmF0dXJl"].join(".")}`],
    ["a password in an address", ["https://user", "pass@shop.example"].join(":")],
    ["a password in a long scheme", [`${"x".repeat(40)}://user`, "pass@shop.example"].join(":")],
    ["a basic sign-in", `basic ${Buffer.from("user:password1").toString("base64")}`],
    ["a basic sign-in as text", ["basic user", "pass-word-123456"].join(":")],
    ["a basic sign-in with hyphens", `basic ${mixed}-_x`],
    ["a bearer token", `bearer ${mixed}`],
    ["a bearer token of digits", "bearer 1234-5678-9012-3456"],
    ["a bearer token with hyphens", "bearer 550e8400-e29b-41d4-a716-446655440000"],
  ])("still refuses %s", (_, text) => {
    expect(scanKit(text)).not.toBeNull();
    expect(found(text)).toContain("RAW_SECRET_FORBIDDEN");
  });
});
