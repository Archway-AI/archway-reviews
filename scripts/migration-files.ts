import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";

/** Installation generations are positive PostgreSQL bigint values in canonical decimal text. */
export function isInstallationGeneration(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[1-9]\d{0,18}$/.test(value) &&
    BigInt(value) <= 9_223_372_036_854_775_807n
  );
}

export function readBounded(path: string, limit: number, expected?: string) {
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

// JSON.parse can turn 1e-400 into zero. An exact integer must have enough
// trailing zeroes to absorb every place to the right of the decimal point.
function requireIntegralToken(token: string) {
  const [mantissa, power = "0"] = token.split(/[eE]/);
  const [whole, fraction = ""] = mantissa!.split(".");
  const digits = whole!.replace("-", "") + fraction;
  let end = digits.length;
  while (end && digits[end - 1] === "0") end--;
  if (end && Number(power) < fraction.length - (digits.length - end))
    throw new Error("Fractional count");
}

// These flat schemas only allow integer numbers. Scan the original fields
// alongside the parsed shape, since JSON.parse hides repeated names.
export function fieldCount(json: string) {
  let count = 0;
  for (let i = 0; i < json.length; i++) {
    const c = json[i];
    if (c === '"') {
      // No key or value in these formats allows an embedded double quote.
      i = json.indexOf('"', i + 1);
      if (i < 0 || json[i - 1] === "\\") throw new Error("Invalid field");
    } else if (c === ":") count++;
    else if (c === "." || c === "e" || c === "E") {
      let start = i;
      while (start > 0 && /[0-9]/.test(json[start - 1]!)) start--;
      while (i + 1 < json.length && /[0-9eE+-]/.test(json[i + 1]!)) i++;
      requireIntegralToken(json.slice(start, i + 1));
    }
  }
  return count;
}

export function writeReport(result: unknown, compact = false) {
  process.stdout.once("error", () => {
    process.exitCode = 2;
    console.error("Unable to write the complete comparison report.");
  });
  process.stdout.write(JSON.stringify(result, null, compact ? 0 : 2) + "\n");
}
