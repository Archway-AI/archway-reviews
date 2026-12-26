import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { isSafeKey } from "../src/domain/safe-key.ts";
import { isUuid } from "../src/domain/uuid.ts";
import { isRecord } from "../src/domain/policy.ts";
import { reconcileRatingParts, reconcileRatings } from "../src/domain/migration-reconciliation.ts";

function readBounded(path: string, limit: number, expected?: string) {
  if (!statSync(path).isFile()) throw new Error("Invalid file");
  const fd = openSync(path, "r");
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > limit) throw new Error("Invalid file");
    const bytes = Buffer.allocUnsafe(info.size);
    let offset = 0;
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!n) throw new Error("Input truncated");
      offset += n;
    }
    if (readSync(fd, Buffer.alloc(1)) !== 0) throw new Error("Input grew");
    if (expected !== undefined && createHash("sha256").update(bytes).digest("hex") !== expected)
      throw new Error("Unapproved bytes");
    return bytes;
  } finally {
    closeSync(fd);
  }
}

const isDigest = (x: unknown): x is string => typeof x === "string" && /^[a-f0-9]{64}$/.test(x);
const isList = (x: unknown): x is string[] =>
  Array.isArray(x) && x.length > 0 && x.length <= 64 && x.every(isDigest);

// This schema is flat, with arrays of strings only. On valid JSON, each
// unquoted colon counts one field, including any repetition JSON.parse hid.
function receiptFieldCount(json: string) {
  let quoted = false;
  let count = 0;
  for (let i = 0; i < json.length; i++) {
    if (json[i] === "\\") i++;
    else if (json[i] === '"') quoted = !quoted;
    else if (!quoted && json[i] === ":") count++;
  }
  return count;
}

function receipt(path: string | undefined, pin: string | undefined) {
  if (!path || !isDigest(pin)) throw new Error("Missing receipt");
  const bytes = readBounded(path, 16384, pin);
  const json = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const r: unknown = JSON.parse(json);
  if (
    !isRecord(r) ||
    Object.keys(r).length !== 11 ||
    receiptFieldCount(json) !== 11 ||
    (r.host !== "shopify" && r.host !== "commerce") ||
    (r.vendor !== "yotpo" && r.vendor !== "judgeme" && r.vendor !== "okendo") ||
    typeof r.tenantId !== "string" ||
    !isUuid(r.tenantId) ||
    typeof r.lifecycleGeneration !== "string" ||
    !/^[1-9]\d{0,18}$/.test(r.lifecycleGeneration) ||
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

function* files(paths: string[], expected?: string[]) {
  let budget = 64 * 1024 * 1024;
  if (paths.length > 64 || (expected && expected.length !== paths.length))
    throw new Error("Wrong part count");
  for (const [index, path] of paths.entries()) {
    const bytes = readBounded(path, budget, expected?.[index]);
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
    files(source, proof?.source),
    files(candidate, proof?.candidate),
    files(inventory, proof?.inventory),
  );
  return proof ? { ...report, receiptSha256: proof.pin } : report;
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
    "Unable to compare snapshots. Supply source.json candidate.json [--inventory catalog.json [--receipt file sha256] [--source-part file | --candidate-part file | --inventory-part file]...]. Check file bounds and unique subjects.",
  );
  process.exitCode = 2;
}
