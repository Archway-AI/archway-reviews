import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { migrate } from "../../src/store/migrate.ts";
import { createTestDb, type TestDb } from "../support/db.ts";

describe("migrate", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await createTestDb();
  });
  // Each test's scratch directory is this database's whole migration history.
  beforeEach(async () => {
    await db.pool.query("truncate schema_migrations");
  });
  afterAll(async () => {
    await db.drop();
  });

  it("applies each file once, in name order, and is safe to run again", async () => {
    const dir = mkdtempSync(join(tmpdir(), "migrations-"));
    writeFileSync(join(dir, "0002_b.sql"), "create table m_b (id int primary key);");
    writeFileSync(join(dir, "0001_a.sql"), "create table m_a (id int primary key);");

    const first = await migrate(db.pool, dir);
    expect(first.applied).toEqual(["0001_a.sql", "0002_b.sql"]);
    const second = await migrate(db.pool, dir);
    expect(second.applied).toEqual([]);

    const { rows } = await db.pool.query("select to_regclass('m_a') a, to_regclass('m_b') b");
    expect(rows[0]).toEqual({ a: "m_a", b: "m_b" });
  });

  it("rolls a failing file back and leaves earlier files recorded", async () => {
    const dir = mkdtempSync(join(tmpdir(), "migrations-"));
    writeFileSync(join(dir, "0001_ok.sql"), "create table m_ok (id int);");
    writeFileSync(join(dir, "0002_bad.sql"), "create table m_half (id int); select nope();");

    await expect(migrate(db.pool, dir)).rejects.toThrow();
    const { rows } = await db.pool.query(
      "select to_regclass('m_ok') ok, to_regclass('m_half') half",
    );
    expect(rows[0]).toEqual({ ok: "m_ok", half: null });
  });
});
