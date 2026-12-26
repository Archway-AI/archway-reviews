import { readFileSync, statSync } from "node:fs";
import { reconcileRatingParts, reconcileRatings } from "../src/domain/migration-reconciliation.ts";

function* files(paths: string[]) {
  let budget = 64 * 1024 * 1024;
  if (paths.length > 64) throw new Error("Too many files");
  for (const path of paths) {
    const info = statSync(path);
    if (!info.isFile() || info.size > budget) throw new Error("Invalid file");
    const bytes = readFileSync(path);
    if (bytes.length !== info.size) throw new Error("Input changed");
    budget -= bytes.length;
    yield JSON.parse(bytes.toString("utf8")) as unknown;
  }
}

const read = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));

function run(args: string[]) {
  const [left, right, flag, catalog] = args;
  if (!left || !right) throw new Error("Missing inputs");
  if (args.length === 2) {
    return reconcileRatings(read(left), read(right));
  }
  if (flag !== "--inventory" || !catalog || args.length % 2 !== 0)
    throw new Error("Expected an inventory");
  const source = [left],
    candidate = [right];
  for (let i = 4; i < args.length; i += 2) {
    switch (args[i]) {
      case "--source-part":
        source.push(args[i + 1]!);
        break;
      case "--candidate-part":
        candidate.push(args[i + 1]!);
        break;
      default:
        throw new Error("Unknown part");
    }
  }
  const [inventory] = files([catalog]);
  return reconcileRatingParts(files(source), files(candidate), inventory);
}

try {
  const result = run(process.argv.slice(2));
  if (!result.matched) process.exitCode = 1;
  process.stdout.once("error", () => {
    process.exitCode = 2;
    console.error("Unable to write the complete comparison report.");
  });
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
} catch {
  console.error(
    "Unable to compare snapshots. Supply source.json candidate.json [--inventory catalog.json [--source-part file | --candidate-part file]...]. Check file bounds and unique subjects.",
  );
  process.exitCode = 2;
}
