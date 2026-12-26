import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";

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

// The receipt and page rows have fixed, flat fields. Count unquoted colons
// before accepting the parsed shape so a repeated name cannot hide a value.
export function fieldCount(json: string) {
  let quoted = false;
  let count = 0;
  for (let i = 0; i < json.length; i++) {
    if (json[i] === "\\") i++;
    else if (json[i] === '"') quoted = !quoted;
    else if (!quoted && json[i] === ":") count++;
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
