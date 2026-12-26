import { readFileSync } from "node:fs";
import { reconcileRatings } from "../src/domain/migration-reconciliation.ts";
const args = process.argv.slice(2);
if (args.length !== 2) {
  console.error("Usage: node scripts/reconcile-ratings.ts source.json candidate.json");
  process.exitCode = 2;
} else {
  try {
    const [before, after] = args.map((path) => JSON.parse(readFileSync(path, "utf8")) as unknown);
    const result = reconcileRatings(before, after);
    console.log(JSON.stringify(result, null, 2));
    if (!result.matched) process.exitCode = 1;
  } catch {
    console.error(
      "Unable to compare snapshots. Supply two nonempty JSON arrays with unique scope, id and five integer star counts for every subject.",
    );
    process.exitCode = 2;
  }
}
