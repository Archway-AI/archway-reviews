// R6 theme app extension advisories:
// - the SSR Product JSON-LD prints the same incentive disclosure as the widget package, so a
//   free-product review says "Received free product…" (FTC 16 CFR 465.5), not "Incentivized review";
// - the photo strip's alt text is translated, like the per-review photos;
// - the SSR Q&A hides the verified-buyer badge when the merchant turns it off, like elements/qa.ts.
// No Liquid engine is installed here, so the JSON-LD test evaluates the snippet's own `if` chain.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FREE_PRODUCT_DISCLOSURE_TEXT } from "../../src/domain/incentive-disclosure.ts";
import { buildProductReviewsJsonLd as coreJsonLd } from "../../src/domain/rich-snippets.ts";
import {
  buildProductReviewsJsonLd as widgetJsonLd,
  type WidgetReviewItem,
} from "../../packages/reviews-widgets/src/index.ts";

const EXT = join(import.meta.dirname, "..", "..", "extensions", "theme-app-extension");
const read = (...parts: string[]) => readFileSync(join(EXT, ...parts), "utf8");

type Rev = Readonly<Record<string, unknown>>;

/** Liquid `blank`: nil, false, an empty or whitespace string, or an empty list. */
function isBlank(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return true;
  if (typeof value === "string") return value.trim() === "";
  return Array.isArray(value) && value.length === 0;
}

function liquidTest(condition: string, rev: Rev): boolean {
  const match = /^rev\.(\w+)(?:\s*(!=|==)\s*blank)?$/.exec(condition.trim());
  if (!match) throw new Error(`unsupported condition: ${condition}`);
  const [, field = "", op] = match;
  const value = rev[field];
  if (op === "!=") return !isBlank(value);
  if (op === "==") return isBlank(value);
  return value !== null && value !== undefined && value !== false;
}

interface Branch {
  active: boolean;
  taken: boolean;
}

/** Renders `if` / `elsif` / `else` / `endif` and `{{ rev.field }}` outputs, nothing else. */
function renderIfChain(template: string, rev: Rev): string {
  const out: string[] = [];
  const stack: Branch[] = [];
  const parentActive = () => stack.slice(0, -1).every((b) => b.active);
  for (const token of template.split(/(\{%-?[\s\S]*?-?%\}|\{\{-?[\s\S]*?-?\}\})/)) {
    const tag = /^\{%-?\s*(\w+)\s*([\s\S]*?)\s*-?%\}$/.exec(token);
    if (tag) {
      const [, name, arg = ""] = tag;
      const top = stack.at(-1);
      if (name === "if") {
        const on = stack.every((b) => b.active) && liquidTest(arg, rev);
        stack.push({ active: on, taken: on });
      } else if (name === "elsif" && top) {
        top.active = parentActive() && !top.taken && liquidTest(arg, rev);
        top.taken ||= top.active;
      } else if (name === "else" && top) {
        top.active = parentActive() && !top.taken;
        top.taken = true;
      } else if (name === "endif" && top) {
        stack.pop();
      } else {
        throw new Error(`unsupported tag: ${token}`);
      }
      continue;
    }
    const output = /^\{\{-?\s*rev\.(\w+)\s*-?\}\}$/.exec(token);
    if (output) {
      if (stack.every((b) => b.active)) out.push(String(rev[output[1]!] ?? ""));
      continue;
    }
    if (token.startsWith("{{")) throw new Error(`unsupported output: ${token}`);
    if (stack.every((b) => b.active)) out.push(token);
  }
  return out.join("");
}

/** The `disclosed_prefix` capture from the JSON-LD snippet, rendered for one review. */
function snippetPrefix(rev: Rev): string {
  const capture =
    /\{%- capture disclosed_prefix -%\}([\s\S]*?)\{%- endcapture -%\}/.exec(
      read("snippets", "archway-review-jsonld.liquid"),
    )?.[1] ?? "";
  expect(capture).not.toBe("");
  // Both capture tags trim with `-`, so the body's outer whitespace never reaches the output.
  return renderIfChain(capture.trim(), rev);
}

function review(overrides: Partial<WidgetReviewItem>): WidgetReviewItem {
  return {
    id: "r1",
    subjectKind: "product",
    productId: "p1",
    rating: 5,
    title: "Great",
    body: "Loved it.",
    authorName: "Sam",
    verifiedBuyer: true,
    insiderLabel: null,
    incentiveDisclosed: false,
    language: "en",
    submittedAt: "2026-12-01T10:00:00.000Z",
    replies: [],
    media: [],
    ...overrides,
  };
}

const CASES: readonly (readonly [string, Partial<WidgetReviewItem>])[] = [
  [
    "a free-product review",
    { incentiveDisclosed: true, incentiveDisclosure: FREE_PRODUCT_DISCLOSURE_TEXT },
  ],
  [
    "a free-product review by an insider",
    {
      insiderLabel: "Employee",
      incentiveDisclosed: true,
      incentiveDisclosure: FREE_PRODUCT_DISCLOSURE_TEXT,
    },
  ],
  [
    "a disclosed coupon review",
    { incentiveDisclosed: true, incentiveDisclosure: "Incentivized review" },
  ],
  ["an older payload with only the disclosed flag", { incentiveDisclosed: true }],
  ["an insider review with no incentive", { insiderLabel: "Founder" }],
  ["a review with no disclosure", {}],
];

describe("SSR Product JSON-LD incentive disclosure", () => {
  it.each(CASES)("%s gets the same review body as the widget package", (_, overrides) => {
    const rev = review(overrides);
    const params = {
      productName: "Mug",
      productUrl: "https://shop.example/products/mug",
      productId: "p1",
      summary: { count: 1, average: 5, histogram: { "1": 0, "2": 0, "3": 0, "4": 0, "5": 1 } },
      reviews: [rev],
    };
    const expected = widgetJsonLd(params).review?.[0]?.reviewBody;
    expect(coreJsonLd(params).review?.[0]?.reviewBody).toBe(expected);
    expect(snippetPrefix(rev as unknown as Rev) + rev.body).toBe(expected);
  });

  it("names the free product in the JSON-LD, not a generic incentive label", () => {
    const rev = review({
      incentiveDisclosed: true,
      incentiveDisclosure: FREE_PRODUCT_DISCLOSURE_TEXT,
    });
    expect(snippetPrefix(rev as unknown as Rev)).toBe(`[${FREE_PRODUCT_DISCLOSURE_TEXT}] `);
  });
});

describe("photo strip alt text", () => {
  it("uses the translated, escaped photo_alt string like the per-review photos", () => {
    const strip = read("snippets", "archway-review-media-strip.liquid");
    const media = read("snippets", "archway-review-media.liquid");
    const alt = `alt="{{ 'reviews.photo_alt' | t | escape }}"`;
    expect(strip).toContain(alt);
    expect(media).toContain(alt);
    expect(strip).not.toContain("Customer review photo");
  });
});

describe("SSR Q&A verified-buyer badge", () => {
  it("shows the badge only when show_verified is on, in reviews and in answers", () => {
    const liquid = read("blocks", "reviews.liquid");
    const uses = [...liquid.matchAll(/'reviews\.verified_buyer' \| t/g)];
    expect(uses).toHaveLength(2);
    for (const use of uses) {
      const before = liquid.slice(0, use.index);
      const guard = [...before.matchAll(/\{%-?\s*(?:if|elsif)\s+([^%]*?)-?%\}/g)].at(-1)?.[1];
      // The whole guard is "<kind check> and show_verified": no `or` can bypass the setting.
      expect(guard, `guard before offset ${use.index}`).toMatch(/\band show_verified\s*$/);
      expect(guard).not.toMatch(/\bor\b/);
    }
  });
});
