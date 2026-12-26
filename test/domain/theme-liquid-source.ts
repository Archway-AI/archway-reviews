// Test helper: a Liquid block's source plus the source of every snippet it renders.
// Contract tests read this so a string that moved from a block into a snippet is still found.
import { readFileSync } from "node:fs";
import { join } from "node:path";

const EXT = join(import.meta.dirname, "..", "..", "extensions", "theme-app-extension");

/** `source` followed by each `{% render 'name' %}` snippet it uses, followed recursively. */
export function withRenderedSnippets(source: string, seen = new Set<string>()): string {
  let all = source;
  for (const match of source.matchAll(/\{%-?\s*render\s+'([\w-]+)'/g)) {
    const name = match[1]!;
    if (seen.has(name)) continue;
    seen.add(name);
    all += `\n${withRenderedSnippets(readFileSync(join(EXT, "snippets", `${name}.liquid`), "utf8"), seen)}`;
  }
  return all;
}
