// Static stand-ins for three Shopify Theme Check rules, because the Shopify CLI is not installed in CI:
// LiquidHTMLSyntaxError (a tag name glued to Liquid), ImgWidthAndHeight, and UnusedAssign.
// Every `.liquid` file in blocks/ and snippets/ is checked.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const EXT = join(import.meta.dirname, "..", "..", "extensions", "theme-app-extension");
const BLOCKS_DIR = join(EXT, "blocks");
const SNIPPETS_DIR = join(EXT, "snippets");

function liquidFiles(): { name: string; source: string }[] {
  const out: { name: string; source: string }[] = [];
  if (existsSync(BLOCKS_DIR)) {
    for (const file of readdirSync(BLOCKS_DIR)) {
      if (file.endsWith(".liquid")) {
        out.push({ name: `blocks/${file}`, source: readFileSync(join(BLOCKS_DIR, file), "utf8") });
      }
    }
  }
  if (existsSync(SNIPPETS_DIR)) {
    for (const file of readdirSync(SNIPPETS_DIR)) {
      if (file.endsWith(".liquid")) {
        out.push({
          name: `snippets/${file}`,
          source: readFileSync(join(SNIPPETS_DIR, file), "utf8"),
        });
      }
    }
  }
  return out;
}

/** Drops `{% comment %}` bodies and the `{% schema %}` JSON, which are not rendered markup. */
function markup(source: string): string {
  return source
    .replace(/\{%-?\s*comment\s*-?%\}[\s\S]*?\{%-?\s*endcomment\s*-?%\}/g, "")
    .replace(/\{%-?\s*schema\s*-?%\}[\s\S]*?\{%-?\s*endschema\s*-?%\}/g, "");
}

// `<h3{% if x %} lang="y"{% endif %}>` is a valid conditional attribute, so `{% if` and `{% unless`
// are allowed after a tag name. Any `{{` or other tag glued to a tag name is the parse error.
const GLUED = /<[a-zA-Z][\w-]*(\{\{|\{%-?(?!\s*(?:if|unless)\b))/g;
/** Theme Check's parser reads `<h3{{ x }}>` as one element name, so the `{{ x }}` is never a read. */
const GLUED_OUTPUT = /<[a-zA-Z][\w-]*(\{\{[\s\S]*?\}\}|\{%[\s\S]*?%\})/g;

const files = liquidFiles();

describe("theme extension passes the Theme Check rules we can run offline", () => {
  it("finds the blocks", () => {
    expect(files.map((f) => f.name)).toContain("blocks/reviews.liquid");
  });

  it.each(files)("$name: no tag name is followed directly by Liquid", ({ source }) => {
    expect(markup(source).match(GLUED) ?? []).toEqual([]);
  });

  it.each(files)("$name: every <img> has width and height", ({ source }) => {
    const bad = (markup(source).match(/<img\b[^>]*?(?:\{%[\s\S]*?%\}[^>]*?)*>/g) ?? []).filter(
      (tag) => !/\swidth=/.test(tag) || !/\sheight=/.test(tag),
    );
    expect(bad).toEqual([]);
  });

  it.each(files)("$name: every assign and capture is read later", ({ source }) => {
    const text = markup(source).replace(GLUED_OUTPUT, "<glued/>");
    const unused: string[] = [];
    const declaration = /\{%-?\s*(?:assign|capture)\s+([A-Za-z_]\w*)/g;
    for (let match = declaration.exec(text); match; match = declaration.exec(text)) {
      const name = match[1]!;
      const after = text.slice(match.index + match[0].length);
      const read = new RegExp(`(?<!(?:assign|capture)\\s+)\\b${name}\\b`);
      if (!read.test(after)) unused.push(name);
    }
    expect(unused).toEqual([]);
  });
});
