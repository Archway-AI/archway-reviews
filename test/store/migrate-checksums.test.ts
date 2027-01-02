// The runner records each migration's SHA-256 and refuses to run when an applied file changed, or
// when the database records a migration the packaged directory does not hold.
import { createHash } from "node:crypto";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { migrate, MigrationChecksumError, MigrationHistoryError } from "../../src/store/migrate.ts";
import { createTestDb, type TestDb } from "../support/db.ts";

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

const A = "create table ck_a (id int primary key);";
const B = "create table ck_b (id int primary key);";

describe("migrate checksums", () => {
  let db: TestDb;
  let dir: string;
  beforeEach(async () => {
    db = await createTestDb();
    // The scratch directory is this database's whole migration history.
    await db.pool.query("truncate schema_migrations");
    dir = mkdtempSync(join(tmpdir(), "migrations-ck-"));
    writeFileSync(join(dir, "9001_ck_a.sql"), A);
    writeFileSync(join(dir, "9002_ck_b.sql"), B);
  });
  afterEach(async () => {
    await db.drop();
  });

  const recorded = async () =>
    (
      await db.pool.query<{ name: string; sha256: string | null }>(
        "select name, sha256 from schema_migrations where name like '900%' order by name",
      )
    ).rows;

  it("records each applied file's SHA-256", async () => {
    expect((await migrate(db.pool, dir)).applied).toEqual(["9001_ck_a.sql", "9002_ck_b.sql"]);
    expect(await recorded()).toEqual([
      { name: "9001_ck_a.sql", sha256: sha256(A) },
      { name: "9002_ck_b.sql", sha256: sha256(B) },
    ]);
  });

  it("applies nothing and keeps the hashes when run again on unchanged files", async () => {
    await migrate(db.pool, dir);
    const before = await recorded();
    expect((await migrate(db.pool, dir)).applied).toEqual([]);
    expect(await recorded()).toEqual(before);
  });

  it("fills in the hash of files a pre-checksum runner applied, without applying them again", async () => {
    await migrate(db.pool, dir);
    // The ledger as the runner before checksums left it: names only.
    await db.pool.query("alter table schema_migrations drop column sha256");

    // Applying a file again would fail, since its table already exists.
    expect((await migrate(db.pool, dir)).applied).toEqual([]);
    expect(await recorded()).toEqual([
      { name: "9001_ck_a.sql", sha256: sha256(A) },
      { name: "9002_ck_b.sql", sha256: sha256(B) },
    ]);
  });

  it("refuses to run, and applies no pending file, when an applied file changed on disk", async () => {
    await migrate(db.pool, dir);
    const edited = `${A}\ncreate index ck_a_id on ck_a (id);`;
    writeFileSync(join(dir, "9001_ck_a.sql"), edited);
    writeFileSync(join(dir, "9003_ck_c.sql"), "create table ck_c (id int primary key);");

    const error = await migrate(db.pool, dir).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(MigrationChecksumError);
    expect(error).toMatchObject({
      file: "9001_ck_a.sql",
      expected: sha256(A),
      actual: sha256(edited),
    });
    expect((error as Error).message).toContain("9001_ck_a.sql");

    const { rows } = await db.pool.query("select to_regclass('ck_c') c, to_regclass('ck_a_id') i");
    expect(rows[0]).toEqual({ c: null, i: null });
    expect(await recorded()).toEqual([
      { name: "9001_ck_a.sql", sha256: sha256(A) },
      { name: "9002_ck_b.sql", sha256: sha256(B) },
    ]);
  });

  it("refuses an edited file that was recorded before checksums, once its hash is filled in", async () => {
    await migrate(db.pool, dir);
    await db.pool.query("update schema_migrations set sha256 = null where name = '9002_ck_b.sql'");
    await migrate(db.pool, dir);
    writeFileSync(join(dir, "9002_ck_b.sql"), `${B} -- edited`);

    await expect(migrate(db.pool, dir)).rejects.toBeInstanceOf(MigrationChecksumError);
  });

  const historyError = async () => {
    const error = await migrate(db.pool, dir).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(MigrationHistoryError);
    return error as MigrationHistoryError;
  };
  const untouched = async () => {
    const { rows } = await db.pool.query("select to_regclass('ck_c') c");
    expect(rows[0]).toEqual({ c: null });
  };

  it("refuses to run, and applies no pending file, when an applied file is gone", async () => {
    await migrate(db.pool, dir);
    rmSync(join(dir, "9001_ck_a.sql"));
    writeFileSync(join(dir, "9003_ck_c.sql"), "create table ck_c (id int primary key);");

    const error = await historyError();
    expect(error.missing).toEqual([{ name: "9001_ck_a.sql", cause: "missing" }]);
    expect(error.message).toContain("9001_ck_a.sql: missing from the packaged migrations");
    expect(error.message).toContain("Restore each file under its recorded name");
    await untouched();
  });

  it("names the new file when an applied file was renamed", async () => {
    await migrate(db.pool, dir);
    renameSync(join(dir, "9002_ck_b.sql"), join(dir, "9002_ck_bee.sql"));
    writeFileSync(join(dir, "9003_ck_c.sql"), "create table ck_c (id int primary key);");

    const error = await historyError();
    expect(error.missing).toEqual([
      { name: "9002_ck_b.sql", cause: "renamed", renamedTo: "9002_ck_bee.sql" },
    ]);
    expect(error.message).toContain("9002_ck_b.sql: renamed to 9002_ck_bee.sql");
    await untouched();
    expect(await recorded()).toEqual([
      { name: "9001_ck_a.sql", sha256: sha256(A) },
      { name: "9002_ck_b.sql", sha256: sha256(B) },
    ]);
  });

  it("refuses to run an older release against a database a newer release migrated", async () => {
    await migrate(db.pool, dir);
    await db.pool.query("insert into schema_migrations (name, sha256) values ($1, $2)", [
      "9999_future.sql",
      sha256("create table future (id int);"),
    ]);
    writeFileSync(join(dir, "9003_ck_c.sql"), "create table ck_c (id int primary key);");

    const error = await historyError();
    expect(error.missing).toEqual([{ name: "9999_future.sql", cause: "ahead" }]);
    expect(error.message).toContain("9999_future.sql: newer than every packaged migration");
    expect(error.message).toContain("migrated by a newer release");
    await untouched();
  });
});

describe("migrate checksums on the real migrations", () => {
  it("records a hash for every real migration in the template database", async () => {
    const db = await createTestDb();
    try {
      const { rows } = await db.pool.query<{ missing: number }>(
        "select count(*)::int as missing from schema_migrations where sha256 is null",
      );
      expect(rows[0]!.missing).toBe(0);
      // The packaged directory holds every migration the template recorded.
      expect((await migrate(db.pool)).applied).toEqual([]);
    } finally {
      await db.drop();
    }
  });
});
