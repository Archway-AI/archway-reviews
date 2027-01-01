import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { filesNeedingDatabase } from "../../vitest.config.ts";
import { findPgBin } from "./pg-discovery.ts";

describe("findPgBin", () => {
  it("trusts PG_BIN alone, so a wrong path never falls back to another server", () => {
    expect(findPgBin({ PG_BIN: "/nonexistent" })).toBeNull();
  });

  it("accepts a directory that holds initdb and pg_ctl", () => {
    const dir = mkdtempSync(join(tmpdir(), "fake-pg-bin-"));
    try {
      writeFileSync(join(dir, "initdb"), "");
      writeFileSync(join(dir, "pg_ctl"), "");
      expect(findPgBin({ PG_BIN: dir })).toBe(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// Fixture sources are built from parts so this file's own text holds no import to scan.
const load = (spec: string) => `import { w } from "${spec}";\n`;
const lazy = (spec: string) => `const { w } = await import("${spec}");\n`;

describe("filesNeedingDatabase", () => {
  let root: string;
  // Built from parts so this file does not look like a database user itself.
  const marker = `inject("pg${"Admin"}Url")`;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "db-need-"));
    mkdirSync(join(root, "support"));
    mkdirSync(join(root, "domain"));
    writeFileSync(join(root, "support", "db.ts"), `export const w = ${marker};\n`);
    writeFileSync(join(root, "support", "world.ts"), load("./db.ts"));
    writeFileSync(join(root, "support", "a.ts"), load("./b.ts"));
    writeFileSync(join(root, "support", "b.ts"), load("./a.ts") + "export const b = 1;\n");
    writeFileSync(join(root, "domain", "pure.test.ts"), load("../support/a.ts"));
    writeFileSync(
      join(root, "domain", "direct.test.ts"),
      `const u = process.env.TEST_${"DATABASE"}_URL;\n`,
    );
    writeFileSync(join(root, "domain", "via-world.test.ts"), load("../support/world.ts"));
    writeFileSync(join(root, "domain", "dynamic.test.ts"), lazy("../support/world.ts"));
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("selects files that read the cluster directly or through a support module", () => {
    const files = ["pure", "direct", "via-world", "dynamic"].map((n) =>
      join(root, "domain", `${n}.test.ts`),
    );
    expect(filesNeedingDatabase(files, root)).toEqual(files.slice(1));
  });
});
