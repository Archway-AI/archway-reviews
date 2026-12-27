import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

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
