/** After pnpm build:admin, measure a cold live load of each Studio screen.
 * Count static dependencies once per route, including shared chunks. Exclude
 * sample data, CSS, fonts and later interactions. This does not measure latency. */
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";

const client = new URL("../apps/admin/dist/client/", import.meta.url);
const manifest = JSON.parse(readFileSync(new URL(".vite/manifest.json", client), "utf8")) as Record<
  string,
  { file: string; imports?: string[]; isEntry?: boolean }
>;
const entry = Object.keys(manifest).find((key) => manifest[key]?.isEntry);
if (!entry) throw new Error("Build Studio first");
const sizes = new Map<string, number>();
function report(route: string, id: string) {
  const seen = new Set<string>();
  let bytes = 0;
  function walk(key: string) {
    const chunk = manifest[key];
    if (!chunk) throw new Error("Missing Studio chunk " + key);
    if (seen.has(chunk.file)) return;
    seen.add(chunk.file);
    let size = sizes.get(chunk.file);
    if (size === undefined) {
      size = gzipSync(readFileSync(new URL(chunk.file, client))).length;
      sizes.set(chunk.file, size);
    }
    bytes += size;
    for (const next of chunk.imports ?? []) walk(next);
  }
  walk(entry!);
  walk(id);
  return { route, files: seen.size, gzipBytes: bytes };
}

const rows = [report("Overview", entry)];
for (const id of Object.keys(manifest).toSorted()) {
  const match = /^src\/studio\/views\/(\w+)View\.tsx$/.exec(id);
  if (match) rows.push(report(match[1]!, id));
}
console.table(rows);
