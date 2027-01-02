// Test helper: runs an ES module script in a fresh `node` process with only PATH in the environment,
// so no happy-dom or jsdom globals exist, as in a Node, Hydrogen, Remix or Next.js server render.
import { spawnSync } from "node:child_process";

export function bareNode(script: string): {
  exitCode: number | null;
  stdout: string;
  stderr: string;
} {
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    env: { PATH: process.env.PATH },
  });
  return { exitCode: run.status, stdout: run.stdout, stderr: run.stderr };
}

/** Throws in the child if any browser global exists, then imports `url` and calls `defineArchwayElements()` twice. */
export function importAndDefine(url: string): ReturnType<typeof bareNode> {
  return bareNode(`
for (const name of ["window", "document", "HTMLElement", "customElements", "matchMedia"])
  if (typeof globalThis[name] !== "undefined") throw new Error(name + " is defined");
const m = await import(${JSON.stringify(url)});
m.defineArchwayElements();
m.defineArchwayElements();
console.log(JSON.stringify(m.ELEMENTS.map(([tag]) => tag)));
`);
}

/** Imports `url` with no DOM and prints its export names. */
export function importExports(url: string): ReturnType<typeof bareNode> {
  return bareNode(`
if (typeof HTMLElement !== "undefined") throw new Error("HTMLElement is defined");
console.log(JSON.stringify(Object.keys(await import(${JSON.stringify(url)}))));
`);
}

export const ELEMENT_TAGS = [
  "archway-star-badge",
  "archway-reviews",
  "archway-reviews-carousel",
  "archway-ugc-gallery",
  "archway-floating-tab",
  "archway-all-reviews",
  "archway-media-lightbox",
];
