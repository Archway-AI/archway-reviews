// The showcase page at a 390px phone width. happy-dom has no layout engine: it applies the
// cascade and evaluates @media against the window width, but it cannot measure boxes, so
// scrollWidth and real overflow are not checked here. These tests check the CSS that decides the
// layout. A real-browser check at 390px is still needed for the pixels.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";
import { describe, expect, it } from "vitest";

const TEMPLATE = join(import.meta.dirname, "..", "showcase", "widgets-showcase.template.html");
const html = readFileSync(TEMPLATE, "utf8");
/** The page's own stylesheet, the first <style> in the template. */
const PAGE_CSS = html.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? "";

async function gridColumns(width: number): Promise<string> {
  const window = new Window({ width, height: 844 });
  try {
    const { document } = window;
    const style = document.createElement("style");
    style.textContent = PAGE_CSS;
    document.head.append(style);
    document.body.innerHTML = `<ul class="grid" id="grid"><li class="card"></li></ul>`;
    const grid = document.getElementById("grid")!;
    return window.getComputedStyle(grid).gridTemplateColumns;
  } finally {
    await window.happyDOM.close();
  }
}

describe("showcase at 390px", () => {
  it("has the page stylesheet to test", () => {
    expect(PAGE_CSS).toContain(".grid");
  });

  it("puts the collection grid in one shrinkable column on a phone", async () => {
    expect(await gridColumns(390)).toBe("minmax(0, 1fr)");
    expect(await gridColumns(420)).toBe("minmax(0, 1fr)");
  });

  it("lets the page column and its grid items shrink below their content", async () => {
    const window = new Window({ width: 390, height: 844 });
    try {
      const { document } = window;
      const style = document.createElement("style");
      style.textContent = PAGE_CSS;
      document.head.append(style);
      document.body.innerHTML = `<main id="main"><section id="s"></section><ul class="grid"><li class="card" id="c"></li></ul></main>`;
      const css = (id: string) => window.getComputedStyle(document.getElementById(id)!);
      expect(css("main").gridTemplateColumns).toBe("minmax(0, 1fr)");
      expect(css("s").minWidth).toMatch(/^0(px)?$/);
      expect(css("c").minWidth).toMatch(/^0(px)?$/);
    } finally {
      await window.happyDOM.close();
    }
  });

  it("breaks long code, headings and paragraphs instead of widening the page", async () => {
    const window = new Window({ width: 390, height: 844 });
    try {
      const { document } = window;
      const style = document.createElement("style");
      style.textContent = PAGE_CSS;
      document.head.append(style);
      document.body.innerHTML = `<h2 id="h">Lightbox</h2><p id="p">Open it with <code id="code">window.ArchwayReviews.openLightbox(items, index)</code>.</p>`;
      for (const id of ["code", "h", "p"]) {
        const css = window.getComputedStyle(document.getElementById(id)!);
        expect(css.overflowWrap, id).toBe("anywhere");
      }
    } finally {
      await window.happyDOM.close();
    }
  });

  it("keeps the multi-column grid on wider screens", async () => {
    expect(await gridColumns(1280)).toBe("repeat(auto-fill, minmax(150px, 1fr))");
    expect(await gridColumns(421)).toBe("repeat(auto-fill, minmax(150px, 1fr))");
  });

  it("sets no fixed width wider than the phone outside a min-width media query", () => {
    const outsideMinWidth = PAGE_CSS.replace(
      /@media[^{]*min-width[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g,
      "",
    );
    const widths = [...outsideMinWidth.matchAll(/(?:^|[;{\s])(?:min-)?width:\s*(\d+)px/g)].map(
      (m) => Number(m[1]),
    );
    expect(widths.filter((px) => px > 390)).toEqual([]);
  });
});
