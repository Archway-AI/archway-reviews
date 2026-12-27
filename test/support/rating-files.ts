import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "vitest";

export function writePinned(path: string, text: string) {
  const bytes = Buffer.from(text);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  writeFileSync(path, bytes);
  return { path, sha256 };
}

export function ratingFiles(cleanup: (fn: () => void) => void) {
  const dir = mkdtempSync(join(tmpdir(), "reviews-snapshots-"));
  cleanup(() => rmSync(dir, { recursive: true, force: true }));

  function pinnedFile(name: string, rows: unknown) {
    return writePinned(join(dir, name), JSON.stringify(rows));
  }

  function file(name: string, rows: unknown) {
    return pinnedFile(name, rows).path;
  }

  function readOnlyOutput() {
    const path = join(dir, "read-only-output");
    writeFileSync(path, "");
    return openSync(path, "r");
  }

  function compare(args: string[], code: number) {
    const result = spawnSync(process.execPath, ["scripts/reconcile-ratings.ts", ...args], {
      encoding: "utf8",
      timeout: 10000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(code);
    if (process.env.REVIEWS_TEST_NATIVE_RATINGS === "1") {
      const rust = spawnSync("tools/reviews-ratings/target/release/reviews-ratings", args, {
        encoding: "utf8",
        timeout: 10000,
      });
      expect(rust.error).toBeUndefined();
      expect(rust.status).toBe(code);
      expect(rust.stdout).toBe(result.stdout);
      expect(rust.stderr).toBe(result.stderr);
    }
    if (code === 2) {
      expect(result.stdout).toBe("");
      expect(result.stderr).not.toContain(dir);
    } else {
      expect(result.stderr).toBe("");
      return JSON.parse(result.stdout) as unknown;
    }
  }

  return { dir, file, pinnedFile, readOnlyOutput, compare };
}
