import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkBoundaries } from "../scripts/check-boundaries.ts";

function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "boundaries-"));
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), body);
  }
  return root;
}

describe("boundaries:check", () => {
  it("accepts the real source tree", () => {
    const repoRoot = join(import.meta.dirname, "..");
    expect(checkBoundaries(join(repoRoot, "src"), repoRoot)).toEqual([]);
    expect(checkBoundaries(join(repoRoot, "apps", "admin", "src"), repoRoot)).toEqual([]);
  });

  it("keeps HTTP, database and host code out of the domain core", () => {
    const root = tree({
      "domain/a.ts":
        'import pg from "pg";\nimport http from "node:http";\nimport { b } from "./b.ts";',
      "domain/b.ts":
        'import { x } from "../store/x.ts";\nimport { createHmac } from "node:crypto";',
    });
    const violations = checkBoundaries(root).map((v) => `${v.file}: ${v.specifier}`);
    expect(violations.toSorted()).toEqual([
      "domain/a.ts: node:http",
      "domain/a.ts: pg",
      "domain/b.ts: ../store/x.ts",
    ]);
  });

  it("keeps the store from reaching up into the service", () => {
    const root = tree({
      "store/a.ts": 'import { s } from "../service/s.ts";\nimport { d } from "../domain/d.ts";',
      "service/s.ts": 'import { a } from "../store/a.ts";',
    });
    expect(checkBoundaries(root).map((v) => `${v.file}: ${v.specifier}`)).toEqual([
      "store/a.ts: ../service/s.ts",
    ]);
  });

  it("blocks production source files from importing test code", () => {
    const repo = tree({
      "src/api/a.ts": 'import { x } from "../../test/support/console-kit-0.1.0/index.ts";',
      "src/runtime/b.ts": 'import { y } from "../../test/helpers.ts";',
      "apps/admin/src/c.tsx": 'import { z } from "../../../test/fixture.ts";',
    });
    expect(
      checkBoundaries(join(repo, "src"), repo).map((v) => `${v.file}: ${v.specifier}`),
    ).toEqual([
      "api/a.ts: ../../test/support/console-kit-0.1.0/index.ts",
      "runtime/b.ts: ../../test/helpers.ts",
    ]);
    expect(
      checkBoundaries(join(repo, "apps", "admin", "src"), repo).map(
        (v) => `${v.file}: ${v.specifier}`,
      ),
    ).toEqual(["c.tsx: ../../../test/fixture.ts"]);
  });
});
