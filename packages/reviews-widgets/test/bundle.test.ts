// Needs every element file to exist and the committed outputs to be built:
// run `pnpm --filter @archwayai/reviews-widgets build` first, then commit the two generated files.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ELEMENT_TAGS, importAndDefine, importExports } from "./bare-node.ts";
import {
  COMMITTED_OUTPUTS,
  IIFE_GZIP_BUDGET,
  REPO_ROOT,
  buildWidgets,
  type BuildResult,
} from "../scripts/build.ts";

describe("widgets bundle", () => {
  let result: BuildResult;
  const text = (path: string) =>
    new TextDecoder().decode(result.files.find((f) => f.path === path)?.contents);

  beforeAll(async () => {
    result = await buildWidgets({ write: false });
  }, 60_000);

  it("keeps the storefront script under 25 KB at default gzip and level 9", () => {
    const asset = text("extensions/theme-app-extension/assets/archway-reviews.js");
    expect(result.iifeDefaultGzipBytes).toBe(gzipSync(asset).length);
    expect(result.iifeGzipBytes).toBe(gzipSync(asset, { level: 9 }).length);
    expect(result.iifeGzipBytes).toBeGreaterThan(1000);
    expect(result.iifeGzipBytes).toBeLessThan(25_000);
    expect(result.iifeDefaultGzipBytes).toBeLessThan(25_000);
    expect(IIFE_GZIP_BUDGET).toBe(25_000);
  });

  it("the committed outputs match a fresh build", () => {
    const expectedCommitted = [
      "extensions/theme-app-extension/assets/archway-reviews.js",
      "extensions/theme-app-extension/assets/archway-reviews-forms.js",
      "examples/widgets-showcase.html",
    ] as const;
    expect(COMMITTED_OUTPUTS).toEqual(expectedCommitted);

    const checkCommitted = (path: string, committed: Buffer) => {
      const fresh = result.files.find((f) => f.path === path);
      expect(fresh, path).toBeDefined();
      expect(Buffer.from(fresh?.contents ?? []).equals(committed), `${path} is stale`).toBe(true);
    };

    checkCommitted(
      "extensions/theme-app-extension/assets/archway-reviews.js",
      readFileSync(join(REPO_ROOT, "extensions/theme-app-extension/assets/archway-reviews.js")),
    );
    checkCommitted(
      "extensions/theme-app-extension/assets/archway-reviews-forms.js",
      readFileSync(
        join(REPO_ROOT, "extensions/theme-app-extension/assets/archway-reviews-forms.js"),
      ),
    );
    checkCommitted(
      "examples/widgets-showcase.html",
      readFileSync(join(REPO_ROOT, "examples/widgets-showcase.html")),
    );
  });

  it("loads the shopper forms from a sibling chunk, and the showcase still inlines them", () => {
    const iife = text("packages/reviews-widgets/dist/widgets.iife.js");
    const forms = text("packages/reviews-widgets/dist/archway-reviews-forms.js");
    expect(iife).toContain("archway-reviews-forms.js");
    expect(iife).not.toContain("Headline (optional)");
    expect(iife).not.toContain("Your question (required)");
    expect(forms).toContain("Headline (optional)");
    expect(iife).not.toContain("Send report");
    expect(forms).toContain("Send report");
    expect(forms).toContain("Your question (required)");
    expect(forms).toContain("ArchwayReviewsForms");
    expect(forms).not.toContain("innerHTML");
    expect(text("extensions/theme-app-extension/assets/archway-reviews-forms.js")).toBe(forms);
    expect(text("examples/widgets-showcase.html")).toContain("Headline (optional)");
  });

  it("reads theme strings in the storefront script and the forms chunk, without the key list", () => {
    const iife = text("packages/reviews-widgets/dist/widgets.iife.js");
    const forms = text("packages/reviews-widgets/dist/archway-reviews-forms.js");
    expect(iife).toContain("script[data-archway-i18n]");
    expect(forms).toContain("script[data-archway-i18n]");
    // I18N_KEYS is for tests and the theme check; `t()` never needs it at runtime.
    expect(iife).not.toContain('"search_placeholder","with_media"');
  });

  it("uses open shadow roots and never writes markup through innerHTML", () => {
    const iife = text("packages/reviews-widgets/dist/widgets.iife.js");
    expect(iife).toMatch(/attachShadow\(\{mode:"open"\}\)/);
    expect(iife).not.toContain("innerHTML");
  });

  it("leaves server-only CSS and demo-only image URLs out of the storefront script", () => {
    const iife = text("packages/reviews-widgets/dist/widgets.iife.js");
    // REVIEWS_WIDGET_THEME_CSS styles SSR markup; the elements never render it.
    expect(iife).not.toContain(".archway-reviews-widget");
    // safeUrl's blob: branch exists only in the offline showcase build.
    expect(iife).not.toContain("blob:");
    expect(iife).not.toContain("data:image");
    const showcase = text("examples/widgets-showcase.html");
    expect(showcase).toContain("blob:");
    expect(showcase).toContain("createObjectURL");
  });

  it("ships the same script under every storefront name", () => {
    const iife = text("packages/reviews-widgets/dist/widgets.iife.js");
    expect(text("packages/reviews-widgets/dist/archway-reviews.js")).toBe(iife);
    expect(text("extensions/theme-app-extension/assets/archway-reviews.js")).toBe(iife);
    expect(iife.startsWith("/* @archwayai/reviews-widgets ")).toBe(true);
    expect(iife.split("\n")[0]).toContain("generated by packages/reviews-widgets/scripts/build.ts");
  });

  it("imports no external module", () => {
    const esm = text("packages/reviews-widgets/dist/index.js");
    expect(esm).not.toMatch(/\bfrom\s*["'](?!\.)/);
    expect(esm).not.toMatch(/\bimport\s*["']/);
    expect(esm).not.toMatch(/\bimport\(/);
    expect(esm).not.toMatch(/\brequire\(/);
    for (const path of ["widgets.iife.js", "archway-reviews.js"]) {
      const source = text(`packages/reviews-widgets/dist/${path}`);
      expect(source, path).not.toMatch(/\bimport\s*\(|\brequire\(|\bfrom\s*["']/);
    }
  });

  it("produces a self-contained showcase page", () => {
    const html = text("examples/widgets-showcase.html");
    expect(html).not.toContain("ARCHWAY_SHOWCASE_BUNDLE");
    expect(html).toContain("__archwayMock");
    expect(html).not.toMatch(/<script[^>]*\ssrc=/i);
    expect(html).not.toMatch(/<link[^>]*rel=["']stylesheet/i);
    // Only the inlined bundle and the page script are scripts; neither contains a stray </script.
    expect(html.match(/<\/script/gi)).toHaveLength(2);
    for (const tag of [
      "archway-star-badge",
      "archway-reviews",
      "archway-reviews-carousel",
      "archway-ugc-gallery",
      "archway-floating-tab",
      "archway-all-reviews",
    ]) {
      expect(html, tag).toContain(`<${tag}`);
    }
  });

  it("copies the hand-written types next to the bundle", () => {
    const element = text("packages/reviews-widgets/dist/archway-reviews.d.ts");
    const jsx = text("packages/reviews-widgets/dist/jsx.d.ts");
    expect(element).toContain('"archway-star-badge": ArchwayStarBadgeElement;');
    expect(element).toContain('export * from "./jsx.js";');
    expect(jsx).toContain('"archway-star-badge": ArchwayJsxBase & ArchwayStarBadgeAttributes;');
    expect(jsx).not.toContain("HTMLElementTagNameMap");
    expect(text("packages/reviews-widgets/dist/react.d.ts")).toContain('from "./jsx.js"');
  });

  describe("server-side import of the built ESM entries", () => {
    const dir = mkdtempSync(join(tmpdir(), "archway-widgets-dist-"));
    afterAll(() => rmSync(dir, { recursive: true, force: true }));
    /** Writes the build's `dist/<name>.js` to a scratch ES module folder and returns its URL. */
    const built = (name: string) => {
      writeFileSync(join(dir, "package.json"), '{"type":"module"}');
      const file = result.files.find((f) => f.path === `packages/reviews-widgets/dist/${name}.js`);
      if (!file) throw new Error(`The build has no dist/${name}.js`);
      writeFileSync(join(dir, `${name}.js`), file.contents);
      return pathToFileURL(join(dir, `${name}.js`)).href;
    };

    it("imports dist/elements.js with no DOM, and defineArchwayElements() is a no-op", () => {
      const run = importAndDefine(built("elements"));
      expect(run.stderr).toBe("");
      expect(run.exitCode).toBe(0);
      expect(JSON.parse(run.stdout)).toEqual(ELEMENT_TAGS);
    });

    it("imports dist/index.js with no DOM", () => {
      const run = importExports(built("index"));
      expect(run.stderr).toBe("");
      expect(run.exitCode).toBe(0);
      expect(JSON.parse(run.stdout)).toContain("renderReviewListHtml");
    });
  });
});
