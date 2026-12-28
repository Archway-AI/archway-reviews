import { readFileSync } from "node:fs";
import {
  fieldCount,
  isInstallationGeneration,
  readBounded,
  writeReport,
} from "./migration-files.ts";
import { isSafeKey } from "../src/domain/safe-key.ts";
import { isUuid } from "../src/domain/uuid.ts";
import { isRecord } from "../src/domain/policy.ts";
import { reconcileRatingParts, reconcileRatings } from "../src/domain/migration-reconciliation.ts";

const isDigest = (x: unknown): x is string => typeof x === "string" && /^[a-f0-9]{64}$/.test(x);
const isList = (x: unknown): x is string[] =>
  Array.isArray(x) && x.length > 0 && x.length <= 64 && x.every(isDigest);

function receipt(path: string | undefined, pin: string | undefined) {
  if (!path || !isDigest(pin)) throw new Error("Missing receipt");
  const bytes = readBounded(path, 16384, pin);
  const json = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const r: unknown = JSON.parse(json);
  if (
    !isRecord(r) ||
    Object.keys(r).length !== 11 ||
    fieldCount(json) !== 11 ||
    (r.host !== "shopify" && r.host !== "commerce") ||
    (r.vendor !== "yotpo" && r.vendor !== "judgeme" && r.vendor !== "okendo") ||
    typeof r.tenantId !== "string" ||
    !isUuid(r.tenantId) ||
    !isInstallationGeneration(r.lifecycleGeneration) ||
    typeof r.account !== "string" ||
    !isSafeKey(r.account) ||
    typeof r.store !== "string" ||
    !isSafeKey(r.store) ||
    typeof r.cutoffUnixMs !== "number" ||
    !Number.isSafeInteger(r.cutoffUnixMs) ||
    r.cutoffUnixMs <= 0 ||
    !isList(r.source) ||
    !isList(r.candidate)
  )
    throw new Error("Invalid receipt");
  if (r.schema === "archway.reviews.rating-files.v1" && isDigest(r.inventory))
    return { pin, source: r.source, candidate: r.candidate, inventory: [r.inventory] };
  if (r.schema === "archway.reviews.rating-files.v2" && isList(r.inventory))
    return { pin, source: r.source, candidate: r.candidate, inventory: r.inventory };
  throw new Error("Invalid inventory receipt");
}

function page(json: string, fields: 2 | 3): unknown[] {
  const rows: unknown = JSON.parse(json);
  if (!Array.isArray(rows) || fieldCount(json) !== rows.length * fields)
    throw new Error("Invalid page fields");
  return rows;
}

// Check the full layout as the arguments are built. A generator only runs on its first read.
function files(paths: string[], fields: 2 | 3, expected?: string[]) {
  if (!paths.length || paths.length > 64 || (expected && expected.length !== paths.length))
    throw new Error("Wrong part count");
  return readPages(paths, fields, expected);
}

function* readPages(paths: string[], fields: 2 | 3, expected?: string[]) {
  let budget = 64 * 1024 * 1024;
  for (const [index, path] of paths.entries()) {
    const bytes = readBounded(path, budget, expected?.[index]);
    budget -= bytes.length;
    yield page(bytes.toString("utf8"), fields);
  }
}

const read = (path: string) => page(readFileSync(path, "utf8"), 3);

function run(args: string[]) {
  const [left, right, flag, catalog] = args;
  if (!left || !right) throw new Error("Missing inputs");
  if (args.length === 2) {
    return reconcileRatings(read(left), read(right));
  }
  const proof = args[4] === "--receipt" ? receipt(args[5], args[6]) : undefined;
  const offset = proof ? 7 : 4;
  if (flag !== "--inventory" || !catalog || (args.length - offset) % 2 !== 0)
    throw new Error("Expected an inventory");
  const source = [left],
    candidate = [right],
    inventory = [catalog];
  for (let i = offset; i < args.length; i += 2) {
    switch (args[i]) {
      case "--inventory-part":
        inventory.push(args[i + 1]!);
        break;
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
  const report = reconcileRatingParts(
    files(source, 3, proof?.source),
    files(candidate, 3, proof?.candidate),
    files(inventory, 2, proof?.inventory),
  );
  return proof ? { ...report, receiptSha256: proof.pin } : report;
}

try {
  const result = run(process.argv.slice(2));
  if (!result.matched) process.exitCode = 1;
  writeReport(result);
} catch {
  console.error(
    "Unable to compare snapshots. Supply source.json candidate.json [--inventory catalog.json [--receipt file sha256] [--source-part file | --candidate-part file | --inventory-part file]...]. Check file bounds and unique subjects.",
  );
  process.exitCode = 2;
}
