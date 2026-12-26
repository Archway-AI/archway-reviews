// The build shrinks the whitespace in each element's CSS template. esbuild's CSS parser must read
// the shrunk text exactly as it reads the source text, so no rule, selector or value changes.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { transform } from "esbuild";
import { describe, expect, it } from "vitest";
import { shrinkCss } from "../scripts/build.ts";

const ELEMENTS = join(import.meta.dirname, "..", "src", "elements");
const CSS_TEMPLATE = /\bconst\s+(\w*(?:CSS|TOKENS))\s*=\s*`((?:[^`\\]|\\[\s\S])*)`/g;

const templates = readdirSync(ELEMENTS)
  .filter((file) => file.endsWith(".ts"))
  .flatMap((file) =>
    [...readFileSync(join(ELEMENTS, file), "utf8").matchAll(CSS_TEMPLATE)].map(
      ([, name = "", css = ""]) => [`${file} ${name}`, css] as const,
    ),
  );

/**
 * esbuild's minified reading of `css`. A `${}` slot reads as a comment, and a bare declaration
 * list is read inside a rule.
 */
async function parsed(css: string): Promise<string> {
  const text = css.replaceAll(/\$\{(\w+)\}/g, "/*$1*/");
  const sheet = text.includes("{") ? text : `x{${text}}`;
  return (await transform(sheet, { loader: "css", minify: true })).code;
}

describe("shrinkCss", () => {
  it("finds the element CSS templates", () => {
    expect(templates.length).toBeGreaterThan(10);
  });

  it.each(templates)("keeps every rule of %s", async (_, css) => {
    const shrunk = shrinkCss(css);
    expect(shrunk.length).toBeLessThanOrEqual(css.length);
    expect(await parsed(shrunk)).toBe(await parsed(css));
  });
});
