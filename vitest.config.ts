import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { defineConfig } from "vitest/config";

// Bracketed so this module does not match its own marker. The scan lives here, not under test/,
// because the source-grep ratchet forbids test files from reading files by computed path.
const DATABASE_MARKER = /pgAdmin[U]rl|pgTempl[a]te|TEST_DATABASE_UR[L]/;
const RELATIVE_IMPORT = /(?:from|import)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g;

/**
 * The files among `files` that need a database: they, or a module they import under `root`,
 * read the cluster that global setup provides.
 */
export function filesNeedingDatabase(files: readonly string[], root: string): string[] {
  const needs = new Map<string, boolean>();
  const visit = (file: string, path: Set<string>): boolean => {
    const known = needs.get(file);
    if (known !== undefined) return known;
    if (path.has(file) || !existsSync(file)) return false;
    const source = readFileSync(file, "utf8");
    path.add(file);
    let result = DATABASE_MARKER.test(source);
    for (const [, spec] of source.matchAll(RELATIVE_IMPORT)) {
      if (result) break;
      const target = resolve(dirname(file), spec!);
      if (target.startsWith(root + "/")) result = visit(target, path);
    }
    path.delete(file);
    // A module cut short by an import cycle is not final, so only a hit is remembered mid-cycle.
    if (result || path.size === 0) needs.set(file, result);
    return result;
  };
  return files.filter((file) => visit(file, new Set()));
}

// Only load an inbox comparison implementation from an explicitly selected, clean checkout.
// The three workloads may use different historical revisions in the same run.
const baselines: Record<string, string> = {};
for (const [name, checkout] of [
  ["paired", process.env.REVIEWS_INBOX_BASELINE],
  ["profile", process.env.REVIEWS_INBOX_PROFILE_BASELINE],
  ["mixed", process.env.REVIEWS_INBOX_MIXED_BASELINE],
] as const) {
  if (!checkout) continue;
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: checkout, encoding: "utf8" }).trim();
  if (git("rev-parse", "--show-prefix") || git("status", "--porcelain"))
    throw new Error("Inbox baselines require a clean checkout root");
  if (
    git("rev-parse", "HEAD") ===
    execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim()
  )
    throw new Error("Inbox comparisons need a different baseline revision");
  baselines[`@inbox-baseline/${name}`] = resolve(checkout, "src/store/decided-reviews.ts");
}

export default defineConfig({
  resolve: { alias: baselines },
  test: {
    include: ["test/**/*.test.ts", "packages/reviews-widgets/test/**/*.test.ts"],
    globalSetup: ["test/support/global-setup.ts"],
    testTimeout: 30_000,
    hookTimeout: 120_000,
    // Type-level claims (for example "the decision input has no rating field") live in *.test-d.ts.
    typecheck: { enabled: true, include: ["test/**/*.test-d.ts"], tsconfig: "tsconfig.json" },
  },
});
