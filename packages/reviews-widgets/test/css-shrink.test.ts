// @vitest-environment happy-dom
// The build shrinks the whitespace in each element's CSS template. esbuild's CSS parser must read
// the shrunk text exactly as it reads the source text, so no rule, selector or value changes.
import { transform } from "esbuild";
import { afterEach, describe, expect, it } from "vitest";
import { shrinkCss } from "../scripts/build.ts";
import { SUMMARY_CSS } from "../src/elements/all-reviews.ts";
import { ArchwayElement, BASE_CSS } from "../src/elements/base.ts";
import { CARD_CSS } from "../src/elements/card.ts";
import { FORM_CSS } from "../src/elements/form.ts";
import { defineArchwayElements, ELEMENTS } from "../src/elements/index.ts";
import { createMockApi } from "../src/elements/mock-api.ts";
import { QA_CSS } from "../src/elements/qa.ts";

defineArchwayElements();

/**
 * esbuild's minified reading of `css`. A `${}` slot reads as a comment, and a bare declaration
 * list is read inside a rule.
 */
async function parsed(css: string): Promise<string> {
  const text = css.replaceAll(/\$\{(\w+)\}/g, "/*$1*/");
  const sheet = text.includes("{") ? text : `x{${text}}`;
  return (await transform(sheet, { loader: "css", minify: true })).code;
}

const EXPORTED_SHEETS: readonly (readonly [string, string])[] = [
  ["BASE_CSS", BASE_CSS],
  ["CARD_CSS", CARD_CSS],
  ["SUMMARY_CSS", SUMMARY_CSS],
  ["QA_CSS", QA_CSS],
  ["FORM_CSS", FORM_CSS],
  [
    "calc and media slot fixture",
    `
      .ar-slide { flex: 0 0 calc((100% - (var(--pv,3) - 1) * 1rem) / var(--pv,3)); }
      @media (max-width: 599px) { .ar-tab > span { display: none !important; } }
      :host([theme=dark]) { \${DARK_TOKENS} }
    `,
  ],
];

afterEach(() => {
  document.body.innerHTML = "";
  ArchwayElement.defaults = {};
});

describe("shrinkCss", () => {
  it.each(EXPORTED_SHEETS)("keeps every rule of %s", async (_, css) => {
    const shrunk = shrinkCss(css);
    expect(shrunk.length).toBeLessThanOrEqual(css.length);
    expect(await parsed(shrunk)).toBe(await parsed(css));
  });

  it("keeps every rule of every mounted custom element shadow stylesheet", async () => {
    const mock = createMockApi({ publicKey: "pk_css_test", reviews: [] });
    ArchwayElement.defaults = { publicKey: "pk_css_test", fetchImpl: mock.fetch };

    let checkedSheets = 0;
    for (const [tag] of ELEMENTS) {
      const el = document.createElement(tag);
      document.body.append(el);
      await Promise.resolve();
      const style = el.shadowRoot?.querySelector("style")?.textContent ?? "";
      if (style.trim().length > 0) {
        checkedSheets += 1;
        const shrunk = shrinkCss(style);
        expect(shrunk.length, tag).toBeLessThanOrEqual(style.length);
        expect(await parsed(shrunk), tag).toBe(await parsed(style));
      }
    }
    expect(checkedSheets).toBeGreaterThanOrEqual(ELEMENTS.length - 1);
  });
});
