import { describe, expect, it } from "vitest";
import { scanStringForRawSecrets as scanKit } from "../../src/domain/config-kit/secrets.ts";
import {
  REVIEWS_CONFIG_SCHEMA_ID,
  REVIEWS_CONFIG_SCHEMA_VERSION,
  defaultReviewsConfigResources,
  scanValueForRawSecrets,
  validateReviewsConfigV1,
} from "../../src/domain/config-v1.ts";

const long = (piece: string, length: number) =>
  piece.repeat(Math.ceil(length / piece.length)).slice(0, length);
const settings = (resources: object) => ({
  schema: REVIEWS_CONFIG_SCHEMA_ID,
  schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
  resources,
});
const found = (value: string) => scanValueForRawSecrets({ title: value }).map((i) => i.code);

const shopKey = ["shpat", "a1B2c3D4e5F6g7H8i9J0"].join("_");

describe("the secret scan of the settings", () => {
  // The sizes let a slow pattern fail instead of hang.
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
    ["addresses and colons", long(`a.a.a.a.a.a.a.a://${":".repeat(280)}`, 1_000_000)],
  ])("reads a long text once: %s", (_, text) => {
    const start = performance.now();
    scanValueForRawSecrets({ title: text });
    expect(performance.now() - start).toBeLessThan(1_500);
  });

  it.each([
    ["a long field name over many keys", { [long("aB", 17_000)]: Array(2_000).fill(shopKey) }],
    ["many keys", { publish_policy: { [long("aB", 256)]: Array(9_000).fill(shopKey) } }],
    [
      "a long query",
      { host: { storefront_base_url: `https://a.example/?${long("a&", 900_000)}` } },
    ],
  ])("answers quickly and briefly: %s", (_, resources) => {
    const start = performance.now();
    const { valid, issues } = validateReviewsConfigV1(settings(resources));
    expect(valid).toBe(false);
    expect(performance.now() - start).toBeLessThan(1_000);
    expect(JSON.stringify(issues).length).toBeLessThan(100_000);
  });

  const hook = (url: string) => ({
    outbound_webhooks: [
      {
        key: "hook",
        url,
        topics: ["review.published"],
        signing_secret_ref: { $secretRef: "env:A" },
      },
    ],
  });
  const split = shopKey.replace("_", "_\t");
  it.each([
    ["a tab in the shop address", { host: { storefront_base_url: `https://a.example/${split}` } }],
    ["a tab in a webhook address", hook(`https://a.example/${split}`)],
    ["capitals in the domain", { host: { shop_domain: "SK-ABC123DEF456GHIJ789.example" } }],
  ])("refuses a key that only shows after the clean-up: %s", (_, resources) => {
    const refused = { valid: false, issues: [{ code: "RAW_SECRET_FORBIDDEN" }] };
    expect(validateReviewsConfigV1(settings(resources))).toMatchObject(refused);
    const overlay = { resources };
    expect(validateReviewsConfigV1(settings({}), { overlay })).toMatchObject(refused);
  });

  it("finds a secret parameter in the long query of an icon address", () => {
    const check = (url: string) => {
      const item = { title: "Safe", subtitle: "Paid", icon: { url, alt: "Badge" } };
      const block = { type: "trust_grid", columns: 2, items: [item, item] };
      const slot = { id: "a", slot: "before_pay_button", order: 1, enabled: true, block };
      return validateReviewsConfigV1(settings({ checkout_cro: { blocks: [slot] } })).issues;
    };
    const query = `https://a.example/i.png?${long("a&", 400_000)}`;
    const start = performance.now();
    expect(check(query)).toEqual([]);
    expect(check(`${query}to%6Ben=1`)).toMatchObject([
      { code: "RAW_SECRET_FORBIDDEN" },
      { code: "RAW_SECRET_FORBIDDEN" },
    ]);
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  it("changes a section that already holds a refused value, but takes no new one", () => {
    const base = defaultReviewsConfigResources("shopify");
    const storefront_base_url = `https://a.example/${shopKey}`;
    const stored = { ...base, host: { ...base.host, storefront_base_url } };
    const send = (host: object) => validateReviewsConfigV1(settings({ host }), { base: stored });
    expect(send({ shop_domain: "b.example" }).valid).toBe(true);
    expect(send({ storefront_base_url: `https://b.example/${split}` }).valid).toBe(false);
  });

  it.each([
    "sk-ii-facial-treatment-essence",
    "sk-hyperpigmentation-serum-30ml",
    "sk-ii-skinpower-airy-milky-lotion-2pack",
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
    ["a provider key of small letters", ["sk", "abcdefghijklmnopqrstuvwx"].join("-")],
    ["a provider key with a long name", ["sk", "observabilityplatform", mixed].join("-")],
    [
      "a provider key in short groups",
      ["sk", "helicone", "a1b2c3d", "e4f5g6h", "i7j8k9l"].join("-"),
    ],
    ["a provider key as uuid", ["sk", "550e8400-e29b-41d4-a716-446655440000"].join("-")],
    ["a private key", `${"-----"}BEGIN RSA PRIVATE KEY${"-----"}`],
    ["a private key without a type", `${"-----"}BEGIN PRIVATE KEY${"-----"}`],
    ["a signed token", ["eyJhbGciOiJI", "eyJzdWIiOiIx", "c2lnbmF0dXJl"].join(".")],
    ["a signed token in a text", `x-${["eyJhbGciOiJI", "eyJzdWIiOiIx", "c2lnbmF0dXJl"].join(".")}`],
    ["a password in an address", ["https://user", "pass@shop.example"].join(":")],
    [
      "a password in an address after an underscore",
      ["DB_https://user", "pass@shop.example"].join(":"),
    ],
    ["a password in a long scheme", [`${"x".repeat(40)}://user`, "pass@shop.example"].join(":")],
    [
      "a password in a long scheme that ends in digits",
      [`x${"1".repeat(40)}://user`, "pass@shop.example"].join(":"),
    ],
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

  it("permits an address with a placeholder, and finds the real one after it", () => {
    const address = (password: string) => ["postgres://user", `${password}@db.example`].join(":");
    const scan = (text: string) => scanKit(text, { allowEnvPlaceholders: true });
    expect(scan(address("${PASS}"))).toBeNull();
    for (const before of ["", "DB_"])
      expect(scan(`${before}${address("${PASS}")},${address("pass")}`)).toBe(
        "url_embedded_credentials",
      );
  });
});
