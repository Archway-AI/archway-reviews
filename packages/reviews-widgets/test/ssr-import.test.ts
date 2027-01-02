// Server renders (Node, Hydrogen, Remix, Next.js) import the widgets with no DOM. Each case runs in
// a fresh `node` process with no happy-dom or jsdom globals and must exit 0 with nothing on stderr.
// bundle.test.ts runs the same checks on the built dist/elements.js and dist/index.js.
import { describe, expect, it } from "vitest";
import { ELEMENT_TAGS, bareNode, importAndDefine, importExports } from "./bare-node.ts";

describe("server-side import of the TypeScript sources", () => {
  it("imports the elements entry, and defineArchwayElements() is a no-op", () => {
    const result = importAndDefine(new URL("../src/elements/index.ts", import.meta.url).href);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(ELEMENT_TAGS);
  });

  it("imports the SSR renderer entry", () => {
    const result = importExports(new URL("../src/index.ts", import.meta.url).href);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toContain("renderReviewListHtml");
  });

  it("runs with no DOM, so an unguarded element class would fail", () => {
    const result = bareNode("class Bad extends HTMLElement {}");
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("HTMLElement is not defined");
  });
});
